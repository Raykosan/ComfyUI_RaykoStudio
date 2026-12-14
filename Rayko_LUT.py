# SPDX-License-Identifier: Apache-2.0
# Copyright 2025-2026 Raykosan (RaykoStudio)
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

import os
import time
import secrets
from fractions import Fraction

import torch
import numpy as np
import cv2
import folder_paths
from PIL import Image
from collections import OrderedDict
from server import PromptServer
from aiohttp import web

try:
    from comfy.utils import ProgressBar
except ImportError:
    ProgressBar = None


class LRUCache:
    def __init__(self, max_size: int = 50):
        self.cache = OrderedDict()
        self.max_size = max_size

    def get(self, key):
        if key not in self.cache:
            return None
        self.cache.move_to_end(key)
        return self.cache[key]

    def put(self, key, value):
        if key in self.cache:
            self.cache.move_to_end(key)
        self.cache[key] = value
        if len(self.cache) > self.max_size:
            self.cache.popitem(last=False)

    def pop(self, key, default=None):
        return self.cache.pop(key, default)

    def clear(self):
        self.cache.clear()


def tensor2pil(tensor):
    arr = (tensor.cpu().numpy() * 255.0).clip(0, 255).astype(np.uint8)
    if arr.ndim == 4:
        arr = arr[0]
    if arr.shape[2] >= 4:
        return Image.fromarray(arr[:, :, :4], 'RGBA').convert('RGB')
    return Image.fromarray(arr, 'RGB')


LUT_CACHE = LRUCache(max_size=10)


def parse_cube_lut(lut_path: str):
    """Parse .cube into [r, g, b, c] float32 array. Returns None on failure."""
    try:
        mtime = os.path.getmtime(lut_path)
        cache_key = f"{lut_path}_{int(mtime)}"
    except OSError:
        return None

    cached = LUT_CACHE.get(cache_key)
    if cached is not None:
        return cached

    try:
        with open(lut_path, 'r', encoding='utf-8', errors='ignore') as f:
            lines = f.readlines()
    except OSError:
        return None

    size = 0
    lut_data = []
    for line in lines:
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        if line.startswith('LUT_3D_SIZE'):
            parts = line.split()
            if len(parts) >= 2:
                try:
                    size = int(parts[1])
                except ValueError:
                    return None
            continue
        if line.startswith(('TITLE', 'DOMAIN_MIN', 'DOMAIN_MAX', 'LUT_1D_SIZE')):
            continue
        parts = line.split()
        if len(parts) == 3:
            try:
                lut_data.append([float(parts[0]), float(parts[1]), float(parts[2])])
            except ValueError:
                continue

    if size < 2 or len(lut_data) != size ** 3:
        return None

    try:
        arr = np.array(lut_data, dtype=np.float32).reshape((size, size, size, 3))
        arr = np.transpose(arr, (2, 1, 0, 3))
    except Exception:
        return None

    LUT_CACHE.put(cache_key, arr)
    return arr


def _apply_lut_bgr(img_bgr: np.ndarray, lut_array: np.ndarray, intensity: float) -> np.ndarray:
    if intensity <= 0.01:
        return img_bgr
    size = lut_array.shape[0]
    if size < 2:
        return img_bgr

    img_float = img_bgr.astype(np.float32) / 255.0
    img_rgb = img_float[:, :, ::-1]

    coords = img_rgb * (size - 1)
    idx = np.floor(coords).astype(np.int32)
    idx = np.clip(idx, 0, size - 2)
    frac = coords - idx

    i0, i1 = idx[:, :, 0], idx[:, :, 0] + 1
    j0, j1 = idx[:, :, 1], idx[:, :, 1] + 1
    k0, k1 = idx[:, :, 2], idx[:, :, 2] + 1
    f0, f1, f2 = frac[:, :, 0], frac[:, :, 1], frac[:, :, 2]

    w000 = (1 - f0) * (1 - f1) * (1 - f2)
    w001 = (1 - f0) * (1 - f1) * f2
    w010 = (1 - f0) * f1 * (1 - f2)
    w011 = (1 - f0) * f1 * f2
    w100 = f0 * (1 - f1) * (1 - f2)
    w101 = f0 * (1 - f1) * f2
    w110 = f0 * f1 * (1 - f2)
    w111 = f0 * f1 * f2

    result = np.zeros_like(img_rgb)
    for c in range(3):
        lut_c = lut_array[:, :, :, c]
        result[:, :, c] = (
            w000 * lut_c[i0, j0, k0] +
            w001 * lut_c[i0, j0, k1] +
            w010 * lut_c[i0, j1, k0] +
            w011 * lut_c[i0, j1, k1] +
            w100 * lut_c[i1, j0, k0] +
            w101 * lut_c[i1, j0, k1] +
            w110 * lut_c[i1, j1, k0] +
            w111 * lut_c[i1, j1, k1]
        )
    result = np.clip(result, 0, 1)
    result_bgr = result[:, :, ::-1]

    if intensity < 1.0:
        result_bgr = img_float * (1.0 - intensity) + result_bgr * intensity
    return np.clip(result_bgr * 255, 0, 255).astype(np.uint8)


def _apply_lut_to_tensor(frames: torch.Tensor, lut_array: np.ndarray, intensity: float, pbar=None) -> torch.Tensor:
    device, dtype = frames.device, frames.dtype
    B = frames.shape[0]
    arr = (frames.cpu().numpy() * 255.0).clip(0, 255).astype(np.uint8)
    out = np.empty_like(arr)
    for i in range(B):
        bgr_in = arr[i][:, :, ::-1].copy()
        bgr_out = _apply_lut_bgr(bgr_in, lut_array, intensity)
        out[i] = bgr_out[:, :, ::-1]
        if pbar is not None:
            try:
                pbar.update(1)
            except Exception:
                pass
    return torch.from_numpy(out.astype(np.float32) / 255.0).to(device=device, dtype=dtype)


def _resolve_luts_dir() -> str:
    input_dir = folder_paths.get_input_directory()
    luts_dir = os.path.join(input_dir, "luts")
    os.makedirs(luts_dir, exist_ok=True)
    return os.path.realpath(luts_dir)


def _validate_lut_name(name: str) -> bool:
    if not name or not isinstance(name, str):
        return False
    if name != name.strip():
        return False
    if name != os.path.basename(name):
        return False
    if '/' in name or '\\' in name or '..' in name:
        return False
    if not name.lower().endswith('.cube'):
        return False
    if len(name) <= len('.cube'):
        return False
    return True


def _resolve_lut_path(name: str):
    if not _validate_lut_name(name):
        return None
    root = _resolve_luts_dir()
    full = os.path.realpath(os.path.join(root, name))
    if not full.startswith(root + os.sep):
        return None
    if not os.path.isfile(full):
        return None
    return full


def _extract_frames_tensor(video_obj):
    frames = None

    if isinstance(video_obj, torch.Tensor):
        frames = video_obj
    elif hasattr(video_obj, 'get_components'):
        try:
            comp = video_obj.get_components()
            if isinstance(comp, (tuple, list)) and len(comp) > 0:
                frames = comp[0]
            elif isinstance(comp, dict):
                frames = comp.get('video') or comp.get('frames') or comp.get('images')
            elif hasattr(comp, 'video'):
                frames = comp.video
            elif hasattr(comp, 'frames'):
                frames = comp.frames
            elif hasattr(comp, 'images'):
                frames = comp.images
            elif hasattr(comp, 'data'):
                frames = comp.data
            else:
                frames = comp
        except Exception as e:
            print(f"[RS LUT] get_components failed: {e}")
            frames = None
    elif isinstance(video_obj, dict):
        frames = video_obj.get('frames') or video_obj.get('images') or video_obj.get('video')

    if frames is None:
        for attr in ('video', 'frames', 'images', 'data'):
            if hasattr(video_obj, attr):
                val = getattr(video_obj, attr)
                if isinstance(val, torch.Tensor):
                    frames = val
                    break

    if not isinstance(frames, torch.Tensor):
        return None

    if frames.dim() == 3:
        frames = frames.unsqueeze(0)
    if frames.dim() == 4 and frames.shape[1] <= 4 and frames.shape[-1] > 4:
        frames = frames.permute(0, 2, 3, 1)
    return frames


def _get_frame_rate(video_obj) -> float:
    if isinstance(video_obj, dict):
        return float(video_obj.get('frame_rate', 24))
    if hasattr(video_obj, 'get_components'):
        try:
            comp = video_obj.get_components()
            if isinstance(comp, dict):
                return float(comp.get('frame_rate', 24))
            if hasattr(comp, 'frame_rate'):
                return float(comp.frame_rate)
        except Exception:
            pass
    return 24.0


def _get_audio(video_obj):
    if isinstance(video_obj, dict):
        return video_obj.get('audio')
    if hasattr(video_obj, 'get_components'):
        try:
            comp = video_obj.get_components()
            if isinstance(comp, dict):
                return comp.get('audio')
            if hasattr(comp, 'audio'):
                return comp.audio
        except Exception:
            pass
    return None


def _reconstruct_video(original, new_frames, frame_rate=24.0, audio=None):
    VideoComponents = None
    VideoFromComponents = None
    for vc_path, vfc_path in (
        ("comfy_api.util.video_types", "comfy_api.input_impl.video_types"),
        ("comfy_api.latest._util.video_types", "comfy_api.latest._input_impl.video_types"),
        ("comfy_api.latest._input.video_types", "comfy_api.latest._input_impl.video_types"),
    ):
        try:
            vc_mod = __import__(vc_path, fromlist=["VideoComponents"])
            vfc_mod = __import__(vfc_path, fromlist=["VideoFromComponents"])
            VideoComponents = getattr(vc_mod, "VideoComponents", None)
            VideoFromComponents = getattr(vfc_mod, "VideoFromComponents", None)
            if VideoComponents and VideoFromComponents:
                break
        except ImportError:
            continue

    if VideoComponents and VideoFromComponents:
        try:
            fr = Fraction(frame_rate).limit_denominator(1000) if frame_rate else Fraction(24, 1)
            components = VideoComponents(
                images=new_frames,
                audio=audio,
                frame_rate=fr,
            )
            return VideoFromComponents(components)
        except Exception as e:
            print(f"[RS LUT] VideoFromComponents construction failed: {e}")

    if isinstance(original, dict):
        result = dict(original)
        result['images'] = new_frames
        return result

    print("[RS LUT] WARNING: returning raw tensor for VIDEO output; "
          "native SaveVideo will not accept it.")
    return new_frames


SESSIONS = {}
PENDING_LUT = LRUCache(max_size=50)
SESSION_TTL = 600.0


def _destroy_session(token: str):
    session = SESSIONS.pop(token, None)
    if not session:
        return
    for p in session.get('frames', []):
        try:
            os.remove(p)
        except OSError:
            pass


def _cleanup_old_sessions():
    now = time.time()
    expired = [t for t, s in SESSIONS.items() if now - s.get('created', 0) > SESSION_TTL]
    for t in expired:
        _destroy_session(t)


def _cleanup_node_files(node_id: str):
    td = folder_paths.get_temp_directory()
    prefix = f"rs_lut_{node_id}_"
    try:
        for f in os.listdir(td):
            if f.startswith(prefix):
                try:
                    os.remove(os.path.join(td, f))
                except OSError:
                    pass
    except OSError:
        pass


def _signal_done(unique_id: str):
    """Notify the frontend that this node finished processing (even if 'executed' misfires)."""
    try:
        PromptServer.instance.send_sync("rs-lut-done", {
            "id": str(unique_id),
            "timestamp": int(time.time() * 1000),
        })
    except Exception:
        pass


@PromptServer.instance.routes.post("/rayko/rs_lut")
async def apply_lut_handler(request):
    try:
        data = await request.json()
        node_id = str(data.get("id", ""))
        token = str(data.get("token", ""))
        lut_path_name = str(data.get("lut_path", "")).strip()
        intensity = int(data.get("lut_intensity", 100))

        if not node_id or token not in SESSIONS:
            return web.json_response({"error": "Invalid token"}, status=400)
        if not (0 <= intensity <= 100):
            return web.json_response({"error": "Invalid intensity"}, status=400)

        full_lut_path = ""
        if lut_path_name:
            full_lut_path = _resolve_lut_path(lut_path_name)
            if not full_lut_path:
                print(f"[RS LUT] Node {node_id}: LUT '{lut_path_name}' not resolvable, will passthrough")
                full_lut_path = ""

        PENDING_LUT.put(node_id, {
            "status": "completed",
            "lut_path": full_lut_path,
            "intensity": intensity,
        })
        return web.json_response({"status": "ok"})
    except Exception as e:
        return web.json_response({"error": str(e)}, status=500)


@PromptServer.instance.routes.post("/rayko/rs_lut/cancel")
async def cancel_lut_handler(request):
    try:
        data = await request.json()
        node_id = str(data.get("node_id", ""))
        token = str(data.get("token", ""))
        if node_id:
            PENDING_LUT.put(node_id, {"status": "cancelled"})
        if token:
            _destroy_session(token)
        if node_id:
            _cleanup_node_files(node_id)
        return web.json_response({"status": "cancelled"})
    except Exception as e:
        return web.json_response({"error": str(e)}, status=500)


@PromptServer.instance.routes.get("/rayko/rs_lut/frame")
async def frame_handler(request):
    try:
        token = request.query.get("token", "")
        index_str = request.query.get("index", "")

        session = SESSIONS.get(token)
        if not session:
            return web.Response(status=404, text="Session not found")
        try:
            index = int(index_str)
        except ValueError:
            return web.Response(status=400, text="Invalid index")
        if not (0 <= index < session['frame_count']):
            return web.Response(status=400, text="Index out of range")

        frame_path = session['frames'][index]
        if not os.path.isfile(frame_path):
            return web.Response(status=404, text="Frame not found")

        with open(frame_path, 'rb') as f:
            body = f.read()
        return web.Response(body=body, content_type='image/png')
    except Exception as e:
        return web.Response(status=500, text=str(e))


class RS_LUT:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "lut_intensity": ("INT", {"default": 100, "min": 0, "max": 100, "step": 1}),
            },
            "optional": {
                "image": ("IMAGE",),
                "video": ("*",),
                "lut_path": ("STRING", {"default": ""}),
            },
            "hidden": {
                "unique_id": "UNIQUE_ID",
            },
        }

    RETURN_TYPES = ("IMAGE", "VIDEO")
    RETURN_NAMES = ("IMAGE", "VIDEO")
    FUNCTION = "apply_lut_node"
    CATEGORY = "🦊 RaykoStudio/lut"
    OUTPUT_NODE = True
    DESCRIPTION = "Apply LUT (.cube) to image or video with interactive preview"

    def apply_lut_node(self, lut_intensity, image=None, video=None, lut_path="", unique_id=None):
        unique_id = str(unique_id) if unique_id is not None else "unknown"

        source_tensor = None
        source_type = None
        original_video = None
        video_frame_rate = 24.0
        video_audio = None
        video_layout_5d = None

        if image is not None and image.numel() > 0:
            t = image
            if t.dim() == 3:
                t = t.unsqueeze(0)
            source_tensor = t
            source_type = "image"
        elif video is not None:
            t = _extract_frames_tensor(video)
            if t is not None:
                if t.dim() == 5:
                    B, T_, H, W, C = t.shape
                    video_layout_5d = (B, T_)
                    t = t.reshape(B * T_, H, W, C)
                source_tensor = t
                source_type = "video"
                original_video = video
                video_frame_rate = _get_frame_rate(video)
                video_audio = _get_audio(video)

        if source_tensor is None:
            raise ValueError(
                "RS LUT: neither `image` nor `video` input provided, "
                "or video frame extraction failed."
            )

        PENDING_LUT.pop(unique_id, None)
        _cleanup_node_files(unique_id)
        _cleanup_old_sessions()
        _resolve_luts_dir()

        frames_flat = source_tensor.cpu()
        total_frames = frames_flat.shape[0]
        bg_h, bg_w = frames_flat.shape[1], frames_flat.shape[2]

        max_preview = 60
        if total_frames <= max_preview:
            preview_indices = list(range(total_frames))
        else:
            preview_indices = [
                int(i * (total_frames - 1) / (max_preview - 1))
                for i in range(max_preview)
            ]

        token = secrets.token_urlsafe(32)
        td = folder_paths.get_temp_directory()
        preview_paths = []
        try:
            for idx, frame_idx in enumerate(preview_indices):
                pil_frame = tensor2pil(frames_flat[frame_idx].unsqueeze(0))
                if max(pil_frame.size) > 512:
                    pil_frame.thumbnail((512, 512), Image.LANCZOS)
                fname = f"rs_lut_{unique_id}_{token[:8]}_{idx}.png"
                fpath = os.path.join(td, fname)
                pil_frame.save(fpath, format='PNG')
                preview_paths.append(fpath)
        except Exception as e:
            for p in preview_paths:
                try:
                    os.remove(p)
                except OSError:
                    pass
            raise RuntimeError(f"RS LUT: failed to save preview frames: {e}")

        SESSIONS[token] = {
            "node_id": unique_id,
            "frames": preview_paths,
            "frame_count": len(preview_paths),
            "total_frames": total_frames,
            "bg_width": bg_w,
            "bg_height": bg_h,
            "created": time.time(),
        }

        PENDING_LUT.put(unique_id, {"status": "pending"})

        lut_path = (lut_path or "").strip()
        print(f"[RS LUT] Node {unique_id}: opening UI "
              f"(lut='{lut_path}', source={source_type}, frames={total_frames})")

        PromptServer.instance.send_sync("rs-lut-start", {
            "id": unique_id,
            "token": token,
            "frame_count": len(preview_paths),
            "total_frames": total_frames,
            "bg_width": bg_w,
            "bg_height": bg_h,
            "lut_path": lut_path,
            "lut_intensity": lut_intensity,
            "timestamp": int(time.time() * 1000),
        })

        print(f"[RS LUT] Node {unique_id}: waiting for user (Apply/Cancel)...")

        while True:
            entry = PENDING_LUT.get(unique_id)
            if entry is None or entry.get("status") != "pending":
                break
            time.sleep(0.05)

        entry = PENDING_LUT.pop(unique_id, None)
        status = entry.get("status") if entry else "None"
        print(f"[RS LUT] Node {unique_id}: response={status}")

        if entry is None or entry.get("status") != "completed":
            print(f"[RS LUT] Node {unique_id}: cancelled")
            _destroy_session(token)
            _cleanup_node_files(unique_id)
            safe = torch.zeros((1, 64, 64, 3))
            _signal_done(unique_id)
            return (safe, None)

        final_lut_path = entry.get("lut_path", "")
        apply_intensity = entry.get("intensity", lut_intensity) / 100.0

        if not final_lut_path:
            print(f"[RS LUT] Node {unique_id}: no LUT selected -> passthrough")
            _destroy_session(token)
            _cleanup_node_files(unique_id)
            _signal_done(unique_id)
            if source_type == "image":
                return (source_tensor, None)
            return (None, original_video)

        print(f"[RS LUT] Node {unique_id}: applying LUT to {total_frames} frames")
        lut_array = parse_cube_lut(final_lut_path)
        if lut_array is None:
            print(f"[RS LUT] Node {unique_id}: LUT parse failed -> passthrough")
            _destroy_session(token)
            _cleanup_node_files(unique_id)
            _signal_done(unique_id)
            if source_type == "image":
                return (source_tensor, None)
            return (None, original_video)

        pbar = ProgressBar(total_frames) if ProgressBar is not None else None
        try:
            out_frames = _apply_lut_to_tensor(frames_flat, lut_array, apply_intensity, pbar)
        except Exception as e:
            _destroy_session(token)
            _cleanup_node_files(unique_id)
            _signal_done(unique_id)
            raise RuntimeError(f"RS LUT: apply failed: {e}")

        _destroy_session(token)
        _cleanup_node_files(unique_id)
        _signal_done(unique_id)

        if source_type == "image":
            return (out_frames, None)

        if video_layout_5d is not None:
            B, T_ = video_layout_5d
            H, W, C = out_frames.shape[1:]
            out_frames = out_frames.reshape(B, T_, H, W, C)

        reconstructed = _reconstruct_video(
            original_video, out_frames, video_frame_rate, video_audio
        )
        return (None, reconstructed)

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return time.time()


try:
    _resolve_luts_dir()
except Exception as e:
    print(f"[RS LUT] Failed to create input/luts directory: {e}")


NODE_CLASS_MAPPINGS = {"RS_LUT": RS_LUT}
NODE_DISPLAY_NAME_MAPPINGS = {"RS_LUT": "🦊 RS LUT"}