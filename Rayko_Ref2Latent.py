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

import node_helpers
import comfy.utils
import math
from comfy_api.latest import ComfyExtension, io

class RSRef2Latent(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="RSRef2Latent",
            display_name="🦊 RS Ref 2 Latent",
            category="🦊 RaykoStudio/latent",
            description="Converts multiple reference images to latents and appends them to conditioning.",
            inputs=[
                io.Vae.Input("vae"),
                io.Conditioning.Input("positive", optional=True),
                io.Conditioning.Input("negative", optional=True),
                io.Autogrow.Input(
                    "images",
                    template=io.Autogrow.TemplatePrefix(
                        io.Image.Input("image"),
                        prefix="image",
                        min=1,
                        max=10,
                    ),
                    optional=True,
                ),
            ],
            outputs=[
                io.Conditioning.Output(display_name="positive"),
                io.Conditioning.Output(display_name="negative"),
                io.Latent.Output(display_name="latent"),
            ],
        )

    @classmethod
    def execute(cls, vae, positive=None, negative=None, images: io.Autogrow.Type = None):
        if vae is None:
            raise RuntimeError("VAE is required. Please connect a VAE loader.")
        if positive is None:
            raise RuntimeError("Positive conditioning is required. Please connect a positive conditioning input.")

        ref_latents = []
        images = images or {}

        for name in sorted(images.keys(), key=lambda n: int(n.removeprefix("image"))):
            image = images[name]
            if image is None:
                continue

            original_height, original_width = image.shape[1], image.shape[2]
            downscale_factor = getattr(vae, 'downscale_factor', 8)
            valid_multiple = downscale_factor * 8

            def round_to_valid(x):
                return ((x + valid_multiple - 1) // valid_multiple) * valid_multiple

            target_width = round_to_valid(original_width)
            target_height = round_to_valid(original_height)

            samples = image.movedim(-1, 1)
            vae_input = comfy.utils.common_upscale(samples, target_width, target_height, "lanczos", "center")
            vae_input = vae_input.movedim(1, -1)

            ref_latent = vae.encode(vae_input[:, :target_height, :target_width, :])
            ref_latents.append(ref_latent)

        if not ref_latents:
            return io.NodeOutput(positive, negative if negative is not None else positive, {"samples": None})

        positive_out = node_helpers.conditioning_set_values(
            positive, {"reference_latents": ref_latents}, append=True
        )
        negative_out = negative
        if negative is not None:
            negative_out = node_helpers.conditioning_set_values(
                negative, {"reference_latents": ref_latents}, append=True
            )

        return io.NodeOutput(positive_out, negative_out, {"samples": ref_latents[0]})

class RSRef2LatentExtension(ComfyExtension):
    @classmethod
    async def get_node_list(cls):
        return [RSRef2Latent]

NODE_CLASS_MAPPINGS = {
    "RSRef2Latent": RSRef2Latent,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "RSRef2Latent": "🦊 RS Ref 2 Latent",
}