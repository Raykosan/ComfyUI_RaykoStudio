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

class RS_Bypass:
    
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "bypass_state": ("STRING", {
                    "default": "{}",
                    "hidden": True
                }),
            }
        }

    RETURN_TYPES = ()
    FUNCTION = "execute"
    CATEGORY = "🦊 RaykoStudio/utility"
    OUTPUT_NODE = True
    DESCRIPTION = "Bypass panel for nodes and groups. Synced with ComfyUI bypass in both directions; state saved with the workflow."

    def execute(self, bypass_state="{}", **kwargs):
        return {}


NODE_CLASS_MAPPINGS = {
    "RS_Bypass": RS_Bypass
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "RS_Bypass": "🦊 RS Bypass Manager"
}
