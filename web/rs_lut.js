import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import { cleanRSInputs } from "./rs_shared_utils.js";

function parseCubeJS(text) {
    const lines = text.split(/\r?\n/);
    let size = 0;
    const data = [];
    for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        if (line.startsWith("LUT_3D_SIZE")) {
            size = parseInt(line.split(/\s+/)[1], 10) || 0;
            continue;
        }
        if (line.startsWith("TITLE") || line.startsWith("DOMAIN_MIN") ||
            line.startsWith("DOMAIN_MAX") || line.startsWith("LUT_1D_SIZE")) continue;
        const p = line.split(/\s+/);
        if (p.length === 3) {
            const a = parseFloat(p[0]), b = parseFloat(p[1]), c = parseFloat(p[2]);
            if (!isNaN(a) && !isNaN(b) && !isNaN(c)) {
                data.push(a, b, c);
            }
        }
    }
    if (size < 2) throw new Error(`Invalid LUT size: ${size}`);
    const expected = size * size * size * 3;
    if (data.length !== expected) {
        throw new Error(`LUT data mismatch: expected ${expected}, got ${data.length}`);
    }
    return { size, data: new Float32Array(data) };
}

function applyLutToImageData(imageData, lut, intensity) {
    const { size, data } = lut;
    const px = imageData.data;
    const len = px.length;
    const sm1 = size - 1;
    const inv255 = 1 / 255;
    const sizeSq = size * size;

    for (let i = 0; i < len; i += 4) {
        const r = px[i] * inv255;
        const g = px[i + 1] * inv255;
        const b = px[i + 2] * inv255;

        const rf = r * sm1, gf = g * sm1, bf = b * sm1;
        const r0 = rf | 0, g0 = gf | 0, b0 = bf | 0;
        const r1 = r0 < sm1 ? r0 + 1 : r0;
        const g1 = g0 < sm1 ? g0 + 1 : g0;
        const b1 = b0 < sm1 ? b0 + 1 : b0;

        const fr = rf - r0, fg = gf - g0, fb = bf - b0;
        const fr1 = 1 - fr, fg1 = 1 - fg, fb1 = 1 - fb;

        const w000 = fr1 * fg1 * fb1;
        const w001 = fr1 * fg1 * fb;
        const w010 = fr1 * fg  * fb1;
        const w011 = fr1 * fg  * fb;
        const w100 = fr  * fg1 * fb1;
        const w101 = fr  * fg1 * fb;
        const w110 = fr  * fg  * fb1;
        const w111 = fr  * fg  * fb;

        const baseB0 = b0 * sizeSq, baseB1 = b1 * sizeSq;
        const baseG0 = g0 * size,   baseG1 = g1 * size;

        const i000 = (baseB0 + baseG0 + r0) * 3;
        const i001 = (baseB1 + baseG0 + r0) * 3;
        const i010 = (baseB0 + baseG1 + r0) * 3;
        const i011 = (baseB1 + baseG1 + r0) * 3;
        const i100 = (baseB0 + baseG0 + r1) * 3;
        const i101 = (baseB1 + baseG0 + r1) * 3;
        const i110 = (baseB0 + baseG1 + r1) * 3;
        const i111 = (baseB1 + baseG1 + r1) * 3;

        let oR = w000*data[i000]   + w001*data[i001]   + w010*data[i010]   + w011*data[i011]
               + w100*data[i100]   + w101*data[i101]   + w110*data[i110]   + w111*data[i111];
        let oG = w000*data[i000+1] + w001*data[i001+1] + w010*data[i010+1] + w011*data[i011+1]
               + w100*data[i100+1] + w101*data[i101+1] + w110*data[i110+1] + w111*data[i111+1];
        let oB = w000*data[i000+2] + w001*data[i001+2] + w010*data[i010+2] + w011*data[i011+2]
               + w100*data[i100+2] + w101*data[i101+2] + w110*data[i110+2] + w111*data[i111+2];

        if (intensity < 1) {
            oR = r * (1 - intensity) + oR * intensity;
            oG = g * (1 - intensity) + oG * intensity;
            oB = b * (1 - intensity) + oB * intensity;
        }

        px[i]     = oR < 0 ? 0 : oR > 1 ? 255 : (oR * 255) | 0;
        px[i + 1] = oG < 0 ? 0 : oG > 1 ? 255 : (oG * 255) | 0;
        px[i + 2] = oB < 0 ? 0 : oB > 1 ? 255 : (oB * 255) | 0;
    }
    return imageData;
}

class FrameLoader {
    constructor(token, frameCount) {
        this.token = token;
        this.frameCount = frameCount;
        this.cache = new Map();
        this.pending = new Map();
        this.maxCache = 40;
    }
    async get(index) {
        if (index < 0 || index >= this.frameCount) return null;
        if (this.cache.has(index)) return this.cache.get(index);
        if (this.pending.has(index)) return this.pending.get(index);
        const p = this._load(index);
        this.pending.set(index, p);
        try {
            const img = await p;
            this._cachePut(index, img);
            return img;
        } finally {
            this.pending.delete(index);
        }
    }
    _cachePut(k, v) {
        this.cache.set(k, v);
        if (this.cache.size > this.maxCache) {
            const firstKey = this.cache.keys().next().value;
            this.cache.delete(firstKey);
        }
    }
    async _load(index) {
        const url = `/rayko/rs_lut/frame?token=${encodeURIComponent(this.token)}&index=${index}`;
        const resp = await api.fetchApi(url);
        if (!resp.ok) throw new Error(`HTTP ${resp.status} loading frame ${index}`);
        const blob = await resp.blob();
        const objUrl = URL.createObjectURL(blob);
        try {
            const img = new Image();
            img.crossOrigin = "Anonymous";
            await new Promise((res, rej) => {
                img.onload = res;
                img.onerror = rej;
                img.src = objUrl;
            });
            return img;
        } finally {
            setTimeout(() => URL.revokeObjectURL(objUrl), 30000);
        }
    }
    clear() {
        this.cache.clear();
        this.pending.clear();
    }
}

const DEFAULT_INTENSITY = 100;
const KNOB_GRAB_RADIUS = 20;
const KNOB_VISIBLE_RADIUS = 7;

app.registerExtension({
    name: "RaykoStudio.RSLUT",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== "RS_LUT") return;

        const origOnNodeCreated = nodeType.prototype.onNodeCreated;
        const origOnConfigure = nodeType.prototype.onConfigure;
        const origOnConnectionsChange = nodeType.prototype.onConnectionsChange;

        nodeType.prototype.onConnectionsChange = function(type, index, connected, link_info, input_info) {
            const r = origOnConnectionsChange ? origOnConnectionsChange.apply(this, arguments) : undefined;
            cleanRSInputs(this, nodeData, true);
            return r;
        };

        nodeType.prototype.onConfigure = function(info) {
            const r = origOnConfigure ? origOnConfigure.apply(this, arguments) : undefined;
            cleanRSInputs(this, nodeData);
            setTimeout(() => cleanRSInputs(this, nodeData), 0);
            setTimeout(() => cleanRSInputs(this, nodeData), 100);
            return r;
        };

        nodeType.prototype.onNodeCreated = function() {
            if (origOnNodeCreated) origOnNodeCreated.apply(this, arguments);
            cleanRSInputs(this, nodeData);
            setTimeout(() => cleanRSInputs(this, nodeData), 0);
            setTimeout(() => cleanRSInputs(this, nodeData), 100);

            this._hiddenWidgets = ["lut_intensity", "lut_path"];
            for (const name of this._hiddenWidgets) {
                const w = this.widgets?.find(w => w.name === name);
                if (w) {
                    w.hidden = true;
                    w.computeSize = () => [0, 0];
                    w.y = 0;
                }
            }

            this._lutPathName = "";
            this._lutIntensity = DEFAULT_INTENSITY;
            this._lutParsed = null;
            this._lutCache = new Map();
            this._lutError = null;
            this._framesLoader = null;
            this._currentFrameIndex = 0;
            this._token = null;
            this._sessionTotal = 0;
            this._sessionPreviewCount = 0;
            this._rawFrame = null;
            this._processedCanvas = document.createElement('canvas');
            this._processedCtx = this._processedCanvas.getContext('2d', { willReadFrequently: true });
            this._previewDirty = false;
            this._previewRAF = null;
            this._isWaiting = false;
            this._isProcessing = false;

            this._hover = { browse: false, intensity: false, reset: false, apply: false, cancel: false, scrubber: false, file: false, resetAll: false };
            this._draggingIntensity = false;
            this._draggingScrubber = false;
            this._intensityGrabOffset = 0;
            this._scrubberGrabOffset = 0;

            this._fileInput = document.createElement('input');
            this._fileInput.type = 'file';
            this._fileInput.accept = '.cube';
            this._fileInput.style.display = 'none';
            document.body.appendChild(this._fileInput);
            this._fileInput.onchange = (e) => this._onFileSelected(e);

            this._syncWidgets();

            this.minWidth = 300;
            this.minHeight = 410;
            this.setSize([300, 410]);

            const lpw = this.widgets?.find(w => w.name === "lut_path");
            if (lpw && typeof lpw.value === "string" && lpw.value) {
                this._lutPathName = lpw.value;
                this._loadLutByName(lpw.value);
            }
            const liw = this.widgets?.find(w => w.name === "lut_intensity");
            if (liw && typeof liw.value === "number") {
                this._lutIntensity = liw.value;
            }

            api.addEventListener("rs-lut-start", (event) => {
                if (String(event.detail.id) !== String(this.id)) return;
                this._openSession(event.detail);
            });

            api.addEventListener("executed", ({ detail }) => {
                const nodeId = detail.node || detail.node_id || detail.display_node;
                if (String(nodeId) === String(this.id)) {
                    console.log(`[RS LUT] Node ${this.id}: executed, cleanup`);
                    this._isProcessing = false;
                    this._isWaiting = false;
                    this._cleanupSession(true);
                }
            });

            api.addEventListener("execution_error", ({ detail }) => {
                const nodeId = detail.node || detail.node_id || detail.display_node;
                if (String(nodeId) === String(this.id)) {
                    console.log(`[RS LUT] Node ${this.id}: execution_error, cleanup`);
                    this._isProcessing = false;
                    this._isWaiting = false;
                    this._cleanupSession(true);
                }
            });

            api.addEventListener("interrupted", () => {
                this._isProcessing = false;
                this._isWaiting = false;
                this._cleanupSession(true);
            });

            api.addEventListener("rs-lut-done", ({ detail }) => {
                if (String(detail.id) !== String(this.id)) return;
                if (!this._isWaiting && !this._isProcessing) return;
                console.log(`[RS LUT] Node ${this.id}: rs-lut-done received`);
                this._isProcessing = false;
                this._isWaiting = false;
                this._cleanupSession(true);
            });
        };

        nodeType.prototype._calcLayout = function() {
            const W = this.size[0];
            const H = this.size[1];
            const titleH = LiteGraph.NODE_TITLE_HEIGHT || 30;
            const padX = 15;
            const topPad = 10;
            const slotClearance = 10;
            const previewGap = 10;
            const bottomPad = 16;

            const hasScrubber = this._sessionPreviewCount > 1 ||
                                (this._isWaiting && this._sessionTotal > 1);
            const scrubberH = hasScrubber ? 24 : 0;
            const scrubberGap = hasScrubber ? 8 : 0;
            const fileRowH = 32;
            const fileGap = 8;
            const intensityH = 30;
            const intensityGap = 10;
            const btnH = 30;

            const belowPreviewH = previewGap + scrubberH + scrubberGap +
                                  fileRowH + fileGap + intensityH + intensityGap +
                                  btnH + bottomPad;
            const availablePreviewH = H - titleH - topPad - slotClearance - belowPreviewH;

            const previewW = W - padX * 2;
            const previewH = Math.max(60, availablePreviewH);
            const previewX = padX;
            const previewY = titleH + topPad + slotClearance;

            let y = previewY + previewH + previewGap;

            const scrubberY = hasScrubber ? y : 0;
            if (hasScrubber) y += scrubberH + scrubberGap;

            const fileRowY = y;
            y += fileRowH + fileGap;

            const intensityY = y;
            y += intensityH + intensityGap;

            const btnsY = y;
            const btnGap = 8;
            const btnW = (W - padX * 2 - btnGap * 2) / 3;

            const computedMinH = titleH + topPad + slotClearance + 60 + belowPreviewH;
            const minH = Math.max(410, computedMinH);
            const minW = 300;

            return {
                W, H, titleH, padX,
                previewX, previewY, previewW, previewH,
                hasScrubber, scrubberY, scrubberH,
                fileRowY, fileRowH,
                intensityY, intensityH,
                btnsY, btnH, btnW, btnGap,
                minW, minH,
            };
        };

        nodeType.prototype._enforceMinSize = function() {
            const L = this._calcLayout();
            const newW = Math.max(L.minW, this.size[0]);
            const newH = Math.max(L.minH, this.size[1]);
            if (newW !== this.size[0] || newH !== this.size[1]) {
                this.setSize([newW, newH]);
            }
        };

        nodeType.prototype._syncWidgets = function() {
            const lpw = this.widgets?.find(w => w.name === "lut_path");
            if (lpw) lpw.value = this._lutPathName || "";
            const liw = this.widgets?.find(w => w.name === "lut_intensity");
            if (liw) liw.value = this._lutIntensity;
        };

        nodeType.prototype._loadLutByName = async function(name) {
            if (!name) { this._lutParsed = null; return; }
            if (this._lutCache.has(name)) {
                this._lutParsed = this._lutCache.get(name);
                this._lutError = null;
                this._schedulePreview();
                return;
            }
            try {
                const url = `/view?filename=${encodeURIComponent(name)}&subfolder=luts&type=input&t=${Date.now()}`;
                const resp = await api.fetchApi(url);
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                const text = await resp.text();
                const lut = parseCubeJS(text);
                this._lutCache.set(name, lut);
                this._lutParsed = lut;
                this._lutError = null;
                this._schedulePreview();
            } catch (e) {
                console.error("[RS LUT] Failed to load LUT:", e);
                this._lutParsed = null;
                this._lutError = String(e.message || e);
                this.setDirtyCanvas(true);
            }
        };

        nodeType.prototype._onFileSelected = async function(event) {
            const file = event.target.files?.[0];
            if (!file) return;
            this._fileInput.value = "";
            try {
                const text = await file.text();
                const lut = parseCubeJS(text);
                this._lutCache.set(file.name, lut);
                this._lutParsed = lut;
                this._lutError = null;

                const blob = new Blob([text], { type: 'text/plain' });
                const fd = new FormData();
                fd.append('image', blob, file.name);
                fd.append('subfolder', 'luts');
                fd.append('type', 'input');
                const resp = await api.fetchApi('/upload/image', { method: 'POST', body: fd });
                if (!resp.ok) throw new Error(`Upload failed: HTTP ${resp.status}`);
                const data = await resp.json();
                const savedName = data.name || file.name;
                this._lutPathName = savedName;
                this._syncWidgets();
                this.setDirtyCanvas(true);
                this._schedulePreview();
            } catch (e) {
                console.error("[RS LUT] Upload/parse error:", e);
                this._lutError = String(e.message || e);
                this._lutParsed = null;
                this.setDirtyCanvas(true);
            }
        };

        nodeType.prototype._openSession = async function(data) {
            this._cleanupSession(false);
            this._token = data.token;
            this._sessionTotal = data.total_frames || data.frame_count;
            this._sessionPreviewCount = data.frame_count;
            this._currentFrameIndex = 0;
            this._isWaiting = true;
            this._isProcessing = false;
            this._framesLoader = new FrameLoader(data.token, data.frame_count);

            this._enforceMinSize();

            if (data.lut_path && data.lut_path !== this._lutPathName) {
                this._lutPathName = data.lut_path;
                this._syncWidgets();
                await this._loadLutByName(data.lut_path);
            } else if (data.lut_path && !this._lutParsed) {
                await this._loadLutByName(data.lut_path);
            }

            if (typeof data.lut_intensity === "number") {
                this._lutIntensity = data.lut_intensity;
                this._syncWidgets();
            }

            await this._loadAndProcessFrame(0);
            this.setDirtyCanvas(true);
        };

        nodeType.prototype._cleanupSession = function(clearState = true) {
            this._isWaiting = false;
            this._isProcessing = false;
            this._token = null;
            this._sessionTotal = 0;
            this._sessionPreviewCount = 0;
            this._currentFrameIndex = 0;
            this._intensityGrabOffset = 0;
            this._scrubberGrabOffset = 0;
            if (this._framesLoader) {
                this._framesLoader.clear();
                this._framesLoader = null;
            }
            this._rawFrame = null;
            if (clearState) {
                this._processedCtx.clearRect(0, 0, this._processedCanvas.width, this._processedCanvas.height);
            }
            this.setDirtyCanvas(true);
        };

        nodeType.prototype._schedulePreview = function() {
            if (this._previewDirty) return;
            this._previewDirty = true;
            this._previewRAF = requestAnimationFrame(() => {
                this._previewDirty = false;
                this._previewRAF = null;
                this._reprocessCurrentFrame();
            });
        };

        nodeType.prototype._loadAndProcessFrame = async function(index) {
            if (!this._framesLoader) return;
            try {
                const img = await this._framesLoader.get(index);
                if (!img) return;
                this._rawFrame = img;
                this._reprocessCurrentFrame();
            } catch (e) {
                console.error("[RS LUT] frame load:", e);
            }
        };

        nodeType.prototype._reprocessCurrentFrame = function() {
            if (!this._rawFrame) return;
            const img = this._rawFrame;
            const w = img.width, h = img.height;
            if (this._processedCanvas.width !== w || this._processedCanvas.height !== h) {
                this._processedCanvas.width = w;
                this._processedCanvas.height = h;
            }
            this._processedCtx.clearRect(0, 0, w, h);
            this._processedCtx.drawImage(img, 0, 0);

            if (this._lutParsed) {
                const intensity = Math.max(0, Math.min(1, this._lutIntensity / 100));
                try {
                    const im = this._processedCtx.getImageData(0, 0, w, h);
                    applyLutToImageData(im, this._lutParsed, intensity);
                    this._processedCtx.putImageData(im, 0, 0);
                } catch (e) {
                    console.error("[RS LUT] applyLutToImageData:", e);
                }
            }
            this.setDirtyCanvas(true);
        };

        nodeType.prototype._onApply = async function() {
            if (!this._token) return;
            const tokenAtApply = this._token;
            try {
                const resp = await api.fetchApi("/rayko/rs_lut", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        id: String(this.id),
                        token: this._token,
                        lut_path: this._lutPathName,
                        lut_intensity: this._lutIntensity,
                    }),
                });
                if (!resp.ok) {
                    const err = await resp.json().catch(() => ({}));
                    console.warn("[RS LUT] Apply rejected:", err.error || resp.status);
                    await this._onCancel();
                    return;
                }
            } catch (e) {
                console.error("[RS LUT] Apply network error:", e);
                await this._onCancel();
                return;
            }
            if (this._token !== tokenAtApply) {
                console.log("[RS LUT] session already finalized during Apply");
                return;
            }
            this._isWaiting = false;
            this._isProcessing = true;
            this.setDirtyCanvas(true);
        };

        nodeType.prototype._onCancel = async function() {
            const token = this._token;
            this._isWaiting = false;
            this._isProcessing = false;
            this._cleanupSession(true);
            try {
                await api.interrupt();
            } catch (e) { /* ignore */ }
            try {
                await fetch("/rayko/rs_lut/cancel", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ node_id: String(this.id), token }),
                });
            } catch (e) { /* ignore */ }
        };

        nodeType.prototype._onReset = function() {
            this._lutPathName = "";
            this._lutParsed = null;
            this._lutIntensity = DEFAULT_INTENSITY;
            this._lutError = null;
            this._syncWidgets();
            this._schedulePreview();
        };

        nodeType.prototype._resetIntensity = function() {
            this._lutIntensity = DEFAULT_INTENSITY;
            this._syncWidgets();
            this._schedulePreview();
            this.setDirtyCanvas(true);
        };

        nodeType.prototype._roundRect = function(ctx, x, y, w, h, r) {
            ctx.beginPath();
            ctx.moveTo(x + r, y);
            ctx.lineTo(x + w - r, y);
            ctx.quadraticCurveTo(x + w, y, x + w, y + r);
            ctx.lineTo(x + w, y + h - r);
            ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
            ctx.lineTo(x + r, y + h);
            ctx.quadraticCurveTo(x, y + h, x, y + h - r);
            ctx.lineTo(x, y + r);
            ctx.quadraticCurveTo(x, y, x + r, y);
            ctx.closePath();
        };

        nodeType.prototype._getIntensityKnobX = function(L) {
            const trackX = L.padX + 78;
            const trackW = (L.W - L.padX * 2) - 78 - 90;
            return trackX + trackW * (this._lutIntensity / 100);
        };

        nodeType.prototype._getScrubberKnobX = function(L) {
            const count = Math.max(1, this._sessionPreviewCount);
            const ratio = count > 1 ? this._currentFrameIndex / (count - 1) : 0;
            return L.padX + ratio * (L.W - L.padX * 2);
        };

        nodeType.prototype.onDrawForeground = function(ctx) {
            if (this.flags?.collapsed) return;

            const L = this._calcLayout();

            this._hit = {
                preview: { x: L.previewX, y: L.previewY, w: L.previewW, h: L.previewH },
                scrubber: L.hasScrubber ? { x: L.padX, y: L.scrubberY, w: L.W - L.padX * 2, h: L.scrubberH } : null,
                file: { x: L.padX, y: L.fileRowY, w: L.W - L.padX * 2, h: L.fileRowH },
                intensity: { x: L.padX, y: L.intensityY, w: L.W - L.padX * 2, h: L.intensityH },
                apply: { x: L.padX, y: L.btnsY, w: L.btnW, h: L.btnH },
                reset: { x: L.padX + L.btnW + L.btnGap, y: L.btnsY, w: L.btnW, h: L.btnH },
                cancel: { x: L.padX + (L.btnW + L.btnGap) * 2, y: L.btnsY, w: L.btnW, h: L.btnH },
            };

            ctx.fillStyle = "#1e1e1e";
            ctx.fillRect(L.previewX, L.previewY, L.previewW, L.previewH);
            ctx.strokeStyle = "#555";
            ctx.lineWidth = 1;
            ctx.strokeRect(L.previewX, L.previewY, L.previewW, L.previewH);

            const showPreview = this._isWaiting || this._isProcessing;

            if (showPreview) {
                if (this._processedCanvas.width > 0 && this._rawFrame) {
                    const cw = this._processedCanvas.width;
                    const ch = this._processedCanvas.height;
                    const scale = Math.min(L.previewW / cw, L.previewH / ch);
                    const dw = cw * scale;
                    const dh = ch * scale;
                    const dx = L.previewX + (L.previewW - dw) / 2;
                    const dy = L.previewY + (L.previewH - dh) / 2;
                    ctx.drawImage(this._processedCanvas, dx, dy, dw, dh);

                    if (this._isProcessing) {
                        const barH = 26;
                        const barY = L.previewY + L.previewH - barH;
                        ctx.fillStyle = "rgba(0,0,0,0.72)";
                        ctx.fillRect(L.previewX, barY, L.previewW, barH);
                        const dotX = L.previewX + 14;
                        const dotY = barY + barH / 2;
                        const t = (Date.now() % 1000) / 1000;
                        const alpha = 0.5 + 0.5 * Math.sin(t * Math.PI * 2);
                        ctx.beginPath();
                        ctx.arc(dotX, dotY, 4, 0, Math.PI * 2);
                        ctx.fillStyle = `rgba(76, 175, 80, ${alpha})`;
                        ctx.fill();
                        ctx.fillStyle = "#4CAF50";
                        ctx.font = "bold 12px sans-serif";
                        ctx.textAlign = "left";
                        ctx.textBaseline = "middle";
                        ctx.fillText("Applying LUT...", dotX + 12, dotY);
                    }
                } else {
                    ctx.fillStyle = "#888";
                    ctx.font = "12px sans-serif";
                    ctx.textAlign = "center";
                    ctx.textBaseline = "middle";
                    ctx.fillText("Loading frame...", L.previewX + L.previewW / 2, L.previewY + L.previewH / 2);
                }
            } else {
                ctx.fillStyle = "#888";
                ctx.font = "12px sans-serif";
                ctx.textAlign = "center";
                ctx.textBaseline = "middle";
                ctx.fillText("▶ Run queue to start", L.previewX + L.previewW / 2, L.previewY + L.previewH / 2);
            }

            if (L.hasScrubber && this._hit.scrubber) {
                const sb = this._hit.scrubber;
                const trackH = 4;
                const trackY = sb.y + sb.h / 2 - trackH / 2;
                ctx.fillStyle = "#333";
                ctx.fillRect(sb.x, trackY, sb.w, trackH);

                const count = Math.max(1, this._sessionPreviewCount);
                const ratio = count > 1 ? this._currentFrameIndex / (count - 1) : 0;
                const knobX = sb.x + ratio * sb.w;
                ctx.fillStyle = "#4CAF50";
                ctx.fillRect(sb.x, trackY, knobX - sb.x, trackH);

                ctx.beginPath();
                ctx.arc(knobX, trackY + trackH / 2, KNOB_VISIBLE_RADIUS, 0, Math.PI * 2);
                ctx.fillStyle = "#fff";
                ctx.fill();
                ctx.strokeStyle = "#4CAF50";
                ctx.lineWidth = 2;
                ctx.stroke();

                ctx.fillStyle = "#aaa";
                ctx.font = "10px monospace";
                ctx.textAlign = "right";
                ctx.textBaseline = "middle";
                const label = `${this._currentFrameIndex + 1} / ${count}  (${this._sessionTotal} total)`;
                ctx.fillText(label, sb.x + sb.w - 4, sb.y + sb.h - 4);
            }

            const fr = this._hit.file;
            ctx.fillStyle = "#252525";
            ctx.strokeStyle = this._hover.file ? "#4CAF50" : "#444";
            ctx.lineWidth = 1;
            this._roundRect(ctx, fr.x, fr.y, fr.w, fr.h, 4);
            ctx.fill();
            ctx.stroke();

            ctx.fillStyle = "#4CAF50";
            ctx.font = "12px sans-serif";
            ctx.textAlign = "left";
            ctx.textBaseline = "middle";
            ctx.fillText("📁", fr.x + 8, fr.y + fr.h / 2);

            const nameX = fr.x + 28;
            const dispName = this._lutPathName
                ? (this._lutPathName.length > 32 ? this._lutPathName.slice(0, 29) + "..." : this._lutPathName)
                : (this._lutError ? `⚠ ${this._lutError}` : "No LUT selected");
            ctx.fillStyle = this._lutError ? "#dc3545" : (this._lutPathName ? "#eee" : "#888");
            ctx.font = "11px monospace";
            ctx.fillText(dispName, nameX, fr.y + fr.h / 2);

            const browseX = fr.x + fr.w - 92;
            const browseW = 84;
            ctx.fillStyle = this._hover.browse ? "#2f2f2f" : "#252525";
            ctx.strokeStyle = this._hover.browse ? "#4CAF50" : "#444";
            this._roundRect(ctx, browseX, fr.y + 4, browseW, fr.h - 8, 4);
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = "#aaa";
            ctx.font = "bold 11px sans-serif";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText("Browse", browseX + browseW / 2, fr.y + fr.h / 2);

            const ir = this._hit.intensity;
            ctx.fillStyle = this._hover.intensity ? "#2a2a2a" : "#252525";
            ctx.strokeStyle = this._hover.intensity || this._draggingIntensity ? "#4CAF50" : "#444";
            ctx.lineWidth = 1;
            this._roundRect(ctx, ir.x, ir.y, ir.w, ir.h, 4);
            ctx.fill();
            ctx.stroke();

            ctx.fillStyle = "#aaa";
            ctx.font = "10px sans-serif";
            ctx.textAlign = "left";
            ctx.textBaseline = "middle";
            ctx.fillText("INTENSITY", ir.x + 8, ir.y + ir.h / 2);

            const trackX = ir.x + 78;
            const trackW = ir.w - 78 - 90;
            const trackY = ir.y + ir.h / 2;
            const trH = 3;
            ctx.fillStyle = "#444";
            ctx.fillRect(trackX, trackY - trH / 2, trackW, trH);
            const ratio = Math.max(0, Math.min(1, this._lutIntensity / 100));
            ctx.fillStyle = "#4CAF50";
            ctx.fillRect(trackX, trackY - trH / 2, trackW * ratio, trH);
            ctx.beginPath();
            ctx.arc(trackX + trackW * ratio, trackY, KNOB_VISIBLE_RADIUS, 0, Math.PI * 2);
            ctx.fillStyle = "#fff";
            ctx.fill();
            ctx.strokeStyle = "#4CAF50";
            ctx.lineWidth = 2;
            ctx.stroke();

            const valW = 44;
            const valX = ir.x + ir.w - valW - 34;
            ctx.fillStyle = "#1a1a1a";
            ctx.strokeStyle = "#444";
            ctx.lineWidth = 1;
            this._roundRect(ctx, valX, ir.y + 4, valW, ir.h - 8, 3);
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = "#4CAF50";
            ctx.font = "bold 11px monospace";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(String(this._lutIntensity), valX + valW / 2, ir.y + ir.h / 2);

            const resetX = ir.x + ir.w - 28;
            ctx.fillStyle = this._hover.reset ? "#2f2f2f" : "#252525";
            ctx.strokeStyle = this._hover.reset ? "#4CAF50" : "#444";
            this._roundRect(ctx, resetX, ir.y + 3, 24, ir.h - 6, 4);
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = "#888";
            ctx.font = "13px sans-serif";
            ctx.fillText("🔄", resetX + 12, ir.y + ir.h / 2);

            const drawBtn = (rect, label, color, hover) => {
                ctx.fillStyle = hover ? "#2f2f2f" : "#252525";
                ctx.strokeStyle = color;
                ctx.lineWidth = 2;
                this._roundRect(ctx, rect.x, rect.y, rect.w, rect.h, 6);
                ctx.fill();
                ctx.stroke();
                ctx.fillStyle = color;
                ctx.textAlign = "center";
                ctx.textBaseline = "middle";
                
                let fontSize = 12;
                ctx.font = `bold ${fontSize}px sans-serif`;
                while (ctx.measureText(label).width > rect.w - 8 && fontSize > 9) {
                    fontSize--;
                    ctx.font = `bold ${fontSize}px sans-serif`;
                }
                
                ctx.fillText(label, rect.x + rect.w / 2, rect.y + rect.h / 2);
            };
            drawBtn(this._hit.apply,  "✔️ APPLY",      "#4CAF50", this._hover.apply);
            drawBtn(this._hit.reset,  "🔄 RESET LUT",  "#FF9800", this._hover.resetAll);
            drawBtn(this._hit.cancel, "❌ CANCEL",     "#dc3545", this._hover.cancel);
        };

        nodeType.prototype._pointIn = function(rect, pos) {
            return rect && pos[0] >= rect.x && pos[0] <= rect.x + rect.w &&
                   pos[1] >= rect.y && pos[1] <= rect.y + rect.h;
        };

        nodeType.prototype._nearIntensityKnob = function(pos) {
            if (!this._hit.intensity) return false;
            const ir = this._hit.intensity;
            const trackX = ir.x + 78;
            const trackW = ir.w - 78 - 90;
            const knobX = trackX + trackW * (this._lutIntensity / 100);
            const knobY = ir.y + ir.h / 2;
            const dx = pos[0] - knobX;
            const dy = pos[1] - knobY;
            return (dx * dx + dy * dy) <= KNOB_GRAB_RADIUS * KNOB_GRAB_RADIUS;
        };

        nodeType.prototype._nearScrubberKnob = function(pos) {
            if (!this._hit.scrubber) return false;
            const sb = this._hit.scrubber;
            const count = Math.max(1, this._sessionPreviewCount);
            const ratio = count > 1 ? this._currentFrameIndex / (count - 1) : 0;
            const knobX = sb.x + ratio * sb.w;
            const knobY = sb.y + sb.h / 2;
            const dx = pos[0] - knobX;
            const dy = pos[1] - knobY;
            return (dx * dx + dy * dy) <= KNOB_GRAB_RADIUS * KNOB_GRAB_RADIUS;
        };

        nodeType.prototype._intensityResetHit = function(pos) {
            if (!this._hit.intensity) return false;
            const ir = this._hit.intensity;
            const rx = ir.x + ir.w - 28;
            const ry = ir.y + 3;
            const rw = 24;
            const rh = ir.h - 6;
            return pos[0] >= rx && pos[0] <= rx + rw && pos[1] >= ry && pos[1] <= ry + rh;
        };

        nodeType.prototype.onMouseDown = function(event, pos) {
            if (this.flags?.collapsed || !this._hit) return false;
            if (this._isProcessing) return false;

            if (this._pointIn(this._hit.apply, pos))  { this._onApply();  return true; }
            if (this._pointIn(this._hit.reset, pos))  { this._onReset();  return true; }
            if (this._pointIn(this._hit.cancel, pos)) { this._onCancel(); return true; }

            if (this._pointIn(this._hit.file, pos)) {
                this._fileInput.click();
                return true;
            }

            if (this._intensityResetHit(pos)) {
                this._resetIntensity();
                return true;
            }

            if (this._hit.intensity) {
                const inRow = this._pointIn(this._hit.intensity, pos);
                const nearKnob = this._nearIntensityKnob(pos);
                if (inRow || nearKnob) {
                    this._draggingIntensity = true;
                    if (nearKnob) {
                        const ir = this._hit.intensity;
                        const trackX = ir.x + 78;
                        const trackW = ir.w - 78 - 90;
                        const knobX = trackX + trackW * (this._lutIntensity / 100);
                        this._intensityGrabOffset = pos[0] - knobX;
                    } else {
                        this._intensityGrabOffset = 0;
                        this._updateIntensityFromMouse(pos[0]);
                    }
                    this.setDirtyCanvas(true);
                    return true;
                }
            }

            if (this._hit.scrubber) {
                const inRow = this._pointIn(this._hit.scrubber, pos);
                const nearKnob = this._nearScrubberKnob(pos);
                if (inRow || nearKnob) {
                    this._draggingScrubber = true;
                    if (nearKnob) {
                        const sb = this._hit.scrubber;
                        const count = Math.max(1, this._sessionPreviewCount);
                        const ratio = count > 1 ? this._currentFrameIndex / (count - 1) : 0;
                        const knobX = sb.x + ratio * sb.w;
                        this._scrubberGrabOffset = pos[0] - knobX;
                    } else {
                        this._scrubberGrabOffset = 0;
                        this._updateScrubberFromMouse(pos[0]);
                    }
                    this.setDirtyCanvas(true);
                    return true;
                }
            }

            return false;
        };

        nodeType.prototype._updateIntensityFromMouse = function(mx) {
            const ir = this._hit.intensity;
            const trackX = ir.x + 78;
            const trackW = ir.w - 78 - 90;
            const adjusted = mx - (this._intensityGrabOffset || 0);
            const r = Math.max(0, Math.min(1, (adjusted - trackX) / trackW));
            this._lutIntensity = Math.round(r * 100);
            this._syncWidgets();
            this._schedulePreview();
            this.setDirtyCanvas(true);
        };

        nodeType.prototype._updateScrubberFromMouse = function(mx) {
            const sb = this._hit.scrubber;
            if (!sb || this._sessionPreviewCount < 2) return;
            const adjusted = mx - (this._scrubberGrabOffset || 0);
            const r = Math.max(0, Math.min(1, (adjusted - sb.x) / sb.w));
            const idx = Math.round(r * (this._sessionPreviewCount - 1));
            if (idx !== this._currentFrameIndex) {
                this._currentFrameIndex = idx;
                this._loadAndProcessFrame(idx);
            }
        };

        nodeType.prototype.onMouseMove = function(event, pos) {
            if (this.flags?.collapsed || !this._hit) return;

            if (this._isProcessing) {
                const any = this._hover.apply || this._hover.cancel || this._hover.resetAll ||
                            this._hover.browse || this._hover.intensity || this._hover.file ||
                            this._hover.scrubber;
                if (any) {
                    this._hover = { browse: false, intensity: false, reset: false, apply: false, cancel: false, scrubber: false, file: false, resetAll: false };
                    this.setDirtyCanvas(true);
                }
                return;
            }

            if (this._draggingIntensity) {
                this._updateIntensityFromMouse(pos[0]);
                return;
            }
            if (this._draggingScrubber) {
                this._updateScrubberFromMouse(pos[0]);
                return;
            }

            const prev = { ...this._hover };
            this._hover = {
                file:      this._pointIn(this._hit.file, pos),
                browse:    this._pointIn(this._hit.file, pos) && pos[0] >= this._hit.file.x + this._hit.file.w - 100,
                intensity: this._pointIn(this._hit.intensity, pos),
                reset:     this._intensityResetHit(pos),
                apply:     this._pointIn(this._hit.apply, pos),
                resetAll:  this._pointIn(this._hit.reset, pos),
                cancel:    this._pointIn(this._hit.cancel, pos),
                scrubber:  this._hit.scrubber && this._pointIn(this._hit.scrubber, pos),
            };

            const changed = Object.keys(this._hover).some(k => this._hover[k] !== prev[k]);
            if (changed) this.setDirtyCanvas(true);
        };

        nodeType.prototype.onMouseUp = function() {
            if (this._draggingIntensity || this._draggingScrubber) {
                this._draggingIntensity = false;
                this._draggingScrubber = false;
                this._intensityGrabOffset = 0;
                this._scrubberGrabOffset = 0;
                this.setDirtyCanvas(true);
            }
        };

        nodeType.prototype.onResize = function(size) {
            if (this.flags?.collapsed) return;
            const L = this._calcLayout();
            if (size[0] < L.minW) size[0] = L.minW;
            if (size[1] < L.minH) size[1] = L.minH;
            this.setDirtyCanvas(true);
        };
    }
});