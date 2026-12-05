// rs_shared_utils.js
// Универсальный фикс фантомных слотов для всех нод RaykoStudio

export function cleanRSInputs(node, nodeData, silent = false) {
    if (!node.inputs) return;
    
    const required = nodeData?.input?.required || {};
    const optional = nodeData?.input?.optional || {};
    const allDefs = { ...required, ...optional };
    
    const newInputs = [];
    
    for (const [name, def] of Object.entries(allDefs)) {
        if (!def) continue;
        
        let type;
        if (Array.isArray(def)) {
            type = def[0];
        } else if (def.type) {
            type = def.type;
        } else {
            continue;
        }
        
        // Проверяем forceInput — если True, это настоящий входной слот, а не виджет
        const options = Array.isArray(def) && def.length > 1 && typeof def[1] === "object" ? def[1] : {};
        const forceInput = options.forceInput === true;
        
        const isWidgetType = !forceInput && (Array.isArray(type) || ["INT", "FLOAT", "STRING", "BOOLEAN"].includes(type));
        
        const existing = node.inputs.find(i => i.name === name);
        
        if (isWidgetType) {
            // Виджет: оставляем слот только если к нему подключен линк
            if (existing && existing.link != null) {
                newInputs.push(existing);
            }
        } else {
            // Настоящий входной слот (сложный тип или forceInput): всегда оставляем
            if (existing) {
                newInputs.push(existing);
            }
        }
    }
    
    let changed = newInputs.length !== node.inputs.length;
    if (!changed) {
        for (let i = 0; i < newInputs.length; i++) {
            if (newInputs[i].name !== node.inputs[i].name) {
                changed = true;
                break;
            }
        }
    }
    
    if (changed) {
        node.inputs = newInputs;
        node.arrange?.();
        if (!silent) node.setDirtyCanvas?.(true, true);
    }
}