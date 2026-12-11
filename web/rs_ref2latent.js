import { app } from "../../scripts/app.js";

app.registerExtension({
    name: "RS.Ref2Latent.Size",
    async beforeRegisterNodeDef(nodeType, nodeData, app) {
        if (nodeData.name !== "RSRef2Latent") return;

        const DEFAULT_WIDTH  = 190;
        const MIN_WIDTH      = 190;
        const DEFAULT_HEIGHT = 260;

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onNodeCreated ? onNodeCreated.apply(this) : undefined;

            this.size = [DEFAULT_WIDTH, DEFAULT_HEIGHT];

            const origOnResize = this.onResize;
            this.onResize = function (size) {
                if (size[0] < MIN_WIDTH) size[0] = MIN_WIDTH;
                if (origOnResize) {
                    origOnResize.apply(this, [size]);
                } else {
                    this.size = size;
                    this.setDirtyCanvas(true, true);
                }
            };

            return r;
        };
    },
});