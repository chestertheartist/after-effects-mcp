/*
  After Effects MCP companion panel
  Install in After Effects' Scripts/ScriptUI Panels folder, restart AE, and open
  Window > After Effects MCP. Network access must be enabled in
  Settings/Preferences > Scripting & Expressions.
*/
#target aftereffects
#targetengine "afterEffectsMcp"

(function afterEffectsMcpPanel(thisObj) {
  // Halves the scheduling wait without adding lease round trips or weakening BUSY behavior.
  var POLL_INTERVAL_MS = 500;
  var WRITE_LEASE_TTL_MS = 60000;
  var PANEL_VERSION = "0.8.3";
  var configFolder = new Folder(Folder.userData.fsName + "/AfterEffectsMCP/connections");
  var legacyConfigFile = new File(Folder.userData.fsName + "/AfterEffectsMCP/connection.json");
  var polling = false;
  var disposed = false;
  var scheduledTaskId = null;
  var statusText;
  var activeWriteLease = null;

  function readConfigFile(file) {
    if (!file.exists) {
      return null;
    }
    if (!file.open("r")) {
      throw new Error("Cannot read " + file.fsName);
    }
    var raw = file.read();
    file.close();
    var config = JSON.parse(raw);
    if (
      config.host !== "127.0.0.1" ||
      typeof config.port !== "number" || config.port < 1 || config.port > 65535 ||
      typeof config.token !== "string" || !/^[0-9a-f]{64}$/i.test(config.token)
    ) {
      throw new Error("Ignored an invalid local bridge registration.");
    }
    return config;
  }

  function readConfigs() {
    var configs = [];
    if (configFolder.exists) {
      var files = configFolder.getFiles("*.json");
      files.sort(function (left, right) { return left.name < right.name ? -1 : 1; });
      for (var i = 0; i < files.length; i++) {
        try {
          var config = readConfigFile(files[i]);
          if (config) {
            configs.push(config);
          }
        } catch (error) {
          // A bridge process may disappear between directory listing and read.
        }
      }
    }
    if (configs.length === 0 && legacyConfigFile.exists) {
      var legacy = readConfigFile(legacyConfigFile);
      if (legacy) {
        configs.push(legacy);
      }
    }
    return configs;
  }

  function utf8Encode(value) {
    return unescape(encodeURIComponent(value));
  }

  function utf8Decode(value) {
    try {
      return decodeURIComponent(escape(value));
    } catch (error) {
      return value;
    }
  }

  function request(config, method, path, body) {
    var socket = new Socket();
    socket.timeout = 2;
    // Normal ExtendScript text sockets strip CR characters from both reads and
    // writes. HTTP/1.1 requires CRLF request lines, so use BINARY mode for the
    // ASCII HTTP envelope and parse the reply in either line-ending form.
    if (!socket.open(config.host + ":" + config.port, "BINARY")) {
      throw new Error("Could not connect to the local MCP bridge.");
    }
    var payload = body ? utf8Encode(JSON.stringify(body)) : "";
    var requestText = method + " " + path + " HTTP/1.1\r\n" +
      "Host: " + config.host + ":" + config.port + "\r\n" +
      "X-AE-MCP-Token: " + config.token + "\r\n" +
      "X-AE-MCP-Panel-Version: " + PANEL_VERSION + "\r\n" +
      "Content-Type: application/json\r\n" +
      "Content-Length: " + payload.length + "\r\n" +
      "Connection: close\r\n\r\n" + payload;
    socket.write(requestText);
    var raw = socket.read(65535);
    socket.close();
    // ExtendScript socket reads strip CR characters unless the socket is in
    // BINARY mode. HTTP replies therefore arrive as LF-separated text here.
    // Accept either representation so this also works in hosts that preserve CR.
    var boundary = raw.indexOf("\n\n");
    var boundaryLength = 2;
    if (boundary < 0) {
      boundary = raw.indexOf("\r\n\r\n");
      boundaryLength = 4;
    }
    if (boundary < 0) {
      throw new Error("The MCP bridge returned an invalid response.");
    }
    var status = parseInt(raw.substring(9, 12), 10);
    var responseBody = raw.substring(boundary + boundaryLength);
    return { status: status, body: responseBody ? JSON.parse(utf8Decode(responseBody)) : null };
  }

  function project() {
    if (!app.project) {
      throw new Error("No After Effects project is open.");
    }
    return app.project;
  }

  function decodeFileName(name) {
    try {
      var decoded = name;
      for (var i = 0; i < 2; i++) {
        var next = decodeURIComponent(decoded);
        if (next === decoded) {
          break;
        }
        decoded = next;
      }
      return decoded;
    } catch (error) {
      return name;
    }
  }

  function summarizeProject() {
    var currentProject = project();
    var compositions = 0;
    var footage = 0;
    for (var i = 1; i <= currentProject.numItems; i++) {
      var item = currentProject.item(i);
      if (item instanceof CompItem) {
        compositions++;
      } else if (item instanceof FootageItem) {
        footage++;
      }
    }
    var active = currentProject.activeItem;
    return {
      projectName: currentProject.file ? decodeFileName(currentProject.file.name) : "Untitled Project",
      projectPath: currentProject.file ? currentProject.file.fsName : null,
      itemCount: currentProject.numItems,
      compositionCount: compositions,
      footageCount: footage,
      activeComposition: active instanceof CompItem ? active.name : null
    };
  }

  function listCompositions() {
    var currentProject = project();
    var compositions = [];
    for (var i = 1; i <= currentProject.numItems; i++) {
      var item = currentProject.item(i);
      if (item instanceof CompItem) {
        compositions.push({
          id: item.id,
          name: item.name,
          width: item.width,
          height: item.height,
          pixelAspect: item.pixelAspect,
          duration: item.duration,
          frameRate: item.frameRate,
          layerCount: item.numLayers
        });
      }
    }
    return { compositions: compositions };
  }

  function findComposition(name) {
    var currentProject = project();
    if (!name && currentProject.activeItem instanceof CompItem) {
      return currentProject.activeItem;
    }
    if (!name) {
      throw new Error("Select a composition in After Effects or provide compositionName.");
    }
    for (var i = 1; i <= currentProject.numItems; i++) {
      var item = currentProject.item(i);
      if (item instanceof CompItem && item.name === name) {
        return item;
      }
    }
    throw new Error("No composition named '" + name + "' exists in this project.");
  }

  function layerKind(layer) {
    if (layer instanceof TextLayer) {
      return "text";
    }
    if (layer instanceof ShapeLayer) {
      return "shape";
    }
    if (layer instanceof CameraLayer) {
      return "camera";
    }
    if (layer instanceof LightLayer) {
      return "light";
    }
    if (layer instanceof AVLayer) {
      return "av";
    }
    return "unknown";
  }

  function listLayers(args) {
    var comp = findComposition(args.compositionName);
    var limit = args.limit || 100;
    var layers = [];
    var count = Math.min(comp.numLayers, limit);
    for (var i = 1; i <= count; i++) {
      var layer = comp.layer(i);
      layers.push({
        index: layer.index,
        name: layer.name,
        kind: layerKind(layer),
        enabled: layer.enabled,
        locked: layer.locked,
        shy: layer.shy,
        inPoint: layer.inPoint,
        outPoint: layer.outPoint,
        startTime: layer.startTime,
        layout: args.includeLayout === false ? null : layerLayout(layer)
      });
    }
    return {
      compositionName: comp.name,
      totalLayerCount: comp.numLayers,
      layers: layers
    };
  }

  function simpleValue(value) {
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
    if (value instanceof Array) {
      var copy = [];
      for (var i = 0; i < value.length; i++) {
        if (typeof value[i] !== "number" && typeof value[i] !== "string" && typeof value[i] !== "boolean") return null;
        copy.push(value[i]);
      }
      return copy;
    }
    return null;
  }

  function collectFillColors(group, output, depth, parentPath) {
    if (!group) return false;
    if (depth > 12 || output.length >= 100) return true;
    parentPath = parentPath || [];
    for (var i = 1; i <= group.numProperties && output.length < 100; i++) {
      var item = group.property(i);
      var path = parentPath.concat([item.propertyIndex || i]);
      if (item.matchName === "ADBE Vector Fill Color") {
        try { output.push({ path: path, color: simpleValue(item.value) }); } catch (ignoredFill) {}
      } else if (item instanceof PropertyGroup) {
        if (collectFillColors(item, output, depth + 1, path)) return true;
      }
    }
    return output.length >= 100;
  }

  function layerLayout(layer) {
    var result = { position: null, scale: null, opacity: null, size: null, fillColors: [], fillColorsTruncated: false };
    try {
      var transform = layer.property("ADBE Transform Group");
      result.position = simpleValue(transform.property("ADBE Position").value);
      result.scale = simpleValue(transform.property("ADBE Scale").value);
      result.opacity = simpleValue(transform.property("ADBE Opacity").value);
    } catch (ignoredPosition) {}
    try {
      if (layer instanceof AVLayer && typeof layer.sourceRectAtTime === "function") {
        var bounds = layer.sourceRectAtTime(0, false);
        result.size = { width: bounds.width, height: bounds.height };
      }
      if (!result.size && layer.source && typeof layer.source.width === "number" && typeof layer.source.height === "number") {
        result.size = { width: layer.source.width, height: layer.source.height };
      }
    } catch (ignoredSize) {}
    if (layer instanceof ShapeLayer) {
      try { result.fillColorsTruncated = collectFillColors(layer.property("ADBE Root Vectors Group"), result.fillColors, 0); } catch (ignoredColors) {}
    }
    return result;
  }

  function propertyTreeValue(property) {
    try { return simpleValue(property.value); } catch (ignored) { return null; }
  }

  function buildPropertyTreeNode(item, parentPath, depth, budget) {
    if (budget.count >= budget.maxNodes) { budget.truncated = true; return null; }
    budget.count++;
    var index = item.propertyIndex || 0;
    var segment = index || item.name;
    var path = parentPath.concat([segment]);
    var node = {
      index: index,
      name: item.name,
      matchName: item.matchName || null,
      path: path,
      canSetEnabled: item.canSetEnabled === true,
      canSetExpression: item.canSetExpression === true,
      value: item instanceof Property ? propertyTreeValue(item) : null
    };
    if (item instanceof PropertyGroup && depth < budget.maxDepth) {
      node.children = [];
      for (var i = 1; i <= item.numProperties && budget.count < budget.maxNodes; i++) {
        var child = buildPropertyTreeNode(item.property(i), path, depth + 1, budget);
        if (child) node.children.push(child);
      }
      if (i <= item.numProperties) { node.truncated = true; budget.truncated = true; }
    } else if (item instanceof PropertyGroup) {
      node.truncated = item.numProperties > 0;
      if (node.truncated) budget.truncated = true;
    }
    return node;
  }

  function listLayerPropertyTree(args) {
    var comp = findComposition(args.compositionName);
    var layer = findLayer(comp, args.layerIndex);
    if (!args.expectedLayerName || layer.name !== args.expectedLayerName) {
      throw new Error("Layer name guard failed at index " + args.layerIndex + ": expected '" + args.expectedLayerName + "', found '" + layer.name + "'. Reinspect before requesting its property tree.");
    }
    var maxDepth = typeof args.maxDepth === "number" ? Math.max(1, Math.min(10, args.maxDepth)) : 8;
    var maxNodes = typeof args.maxNodes === "number" ? Math.max(1, Math.min(200, args.maxNodes)) : 100;
    var budget = { count: 0, maxDepth: maxDepth, maxNodes: maxNodes, truncated: false };
    var root = { name: layer.name, matchName: layer.matchName || null, path: [], children: [] };
    var propertyCount = layer.numProperties || 0;
    for (var i = 1; i <= propertyCount && budget.count < budget.maxNodes; i++) {
      var child = buildPropertyTreeNode(layer.property(i), [], 1, budget);
      if (child) root.children.push(child);
    }
    if (i <= propertyCount) budget.truncated = true;
    return { compositionName: comp.name, layerIndex: layer.index, layerName: layer.name, propertyTree: root, nodeCount: budget.count, maxDepth: maxDepth, maxNodes: maxNodes, truncated: budget.truncated };
  }

  function effectPropertyInfo(group, prefix, output, depth) {
    if (depth > 5 || output.length >= 150) return;
    for (var i = 1; i <= group.numProperties && output.length < 150; i++) {
      var item = group.property(i);
      var path = prefix.concat([item.matchName || i]);
      if (item instanceof PropertyGroup) {
        effectPropertyInfo(item, path, output, depth + 1);
      } else {
        var value = null;
        try { value = item.value; } catch (ignored) {}
        var typeName = "unknown";
        try { typeName = item.propertyValueType.toString(); } catch (ignoredType) {}
        output.push({ name: item.name, matchName: item.matchName, path: path, valueType: typeName, value: value });
      }
    }
  }

  function listEffects(args) {
    var comp = findComposition(args.compositionName);
    var multiple = args.layerIndices !== undefined;
    if ((args.layerIndex !== undefined) === multiple) throw new Error("Supply exactly one of layerIndex or layerIndices.");
    if (args.includeParameters !== undefined && typeof args.includeParameters !== "boolean") throw new Error("includeParameters must be a boolean.");
    var includeParameters = args.includeParameters === undefined ? !multiple : args.includeParameters;
    if (!multiple) return inspectLayerEffects(comp, findLayer(comp, args.layerIndex), includeParameters);
    if (!(args.layerIndices instanceof Array) || args.layerIndices.length < 1 || args.layerIndices.length > 200) {
      throw new Error("Multi-layer effect inspection needs between 1 and 200 layer indices.");
    }
    var layers = [];
    var seen = {};
    for (var layerIndex = 0; layerIndex < args.layerIndices.length; layerIndex++) {
      var index = args.layerIndices[layerIndex];
      if (typeof index !== "number" || index < 1 || index % 1 !== 0) throw new Error("Layer indices must be positive integers.");
      if (seen[index]) throw new Error("Effect inspection contains duplicate layer index " + index + ".");
      seen[index] = true;
      layers.push(inspectLayerEffects(comp, findLayer(comp, index), includeParameters));
    }
    return { compositionName: comp.name, compositionId: comp.id, layerCount: layers.length, layers: layers };
  }

  function inspectLayerEffects(comp, layer, includeParameters) {
    var parade = layer.property("ADBE Effect Parade");
    var effects = [];
    if (!parade) return { compositionName: comp.name, layerIndex: layer.index, layerName: layer.name, effects: effects };
    for (var i = 1; i <= parade.numProperties; i++) {
      var effect = parade.property(i);
      var info = { index: i, name: effect.name, matchName: effect.matchName, enabled: effect.enabled };
      if (includeParameters) {
        info.parameters = [];
        effectPropertyInfo(effect, [], info.parameters, 0);
      }
      effects.push(info);
    }
    return { compositionName: comp.name, layerIndex: layer.index, layerName: layer.name, effects: effects };
  }

  function listAvailableEffects(args) {
    var query = String(args.query || "").toLowerCase();
    var effects = [];
    // Cache app.effects once: repeatedly evaluating the host property inside
    // the loop can cause After Effects to rebuild the full registry per item.
    var available = app.effects;
    var scanLimit = Math.min(available.length, 2000);
    var i = 0;
    for (; i < scanLimit && effects.length < 500; i++) {
      var effect = available[i];
      var displayName = effect.displayName || "";
      var matchName = effect.matchName || "";
      if (!query || displayName.toLowerCase().indexOf(query) >= 0 || matchName.toLowerCase().indexOf(query) >= 0) {
        effects.push({ displayName: displayName, matchName: matchName, category: effect.category || "" });
      }
    }
    return {
      effects: effects,
      totalReturned: effects.length,
      totalScanned: i,
      truncated: i < available.length,
      query: query
    };
  }

  function requireSavedProject() {
    var currentProject = project();
    if (!currentProject.file) {
      throw new Error("Save the After Effects project before running creation tools.");
    }
    return currentProject;
  }

  function withUndoGroup(name, callback) {
    app.beginUndoGroup(name);
    try {
      return callback();
    } finally {
      app.endUndoGroup();
    }
  }

  function findLayer(comp, layerIndex) {
    if (layerIndex < 1 || layerIndex > comp.numLayers) {
      throw new Error("Layer index " + layerIndex + " is outside composition '" + comp.name + "'.");
    }
    return comp.layer(layerIndex);
  }

  function currentLayerIndex(comp, layer) {
    var layerId = null;
    try { if (typeof layer.id === "number") layerId = layer.id; } catch (ignoredId) {}
    for (var i = 1; i <= comp.numLayers; i++) {
      var candidate = comp.layer(i);
      if (candidate === layer) return i;
      if (layerId !== null) {
        try { if (candidate.id === layerId) return i; } catch (ignoredCandidateId) {}
      }
    }
    return layer.index;
  }

  function rgbColor(color) {
    if (!(color instanceof Array) || (color.length !== 3 && color.length !== 4)) throw new Error("Color must contain RGB or RGBA values.");
    return [color[0], color[1], color[2], color.length === 4 ? color[3] : 1];
  }

  function colorAlpha(color) {
    return color instanceof Array && color.length === 4 ? color[3] : 1;
  }

  function removeLayer(args) {
    requireSavedProject();
    var comp = findComposition(args.compositionName);
    var layer = findLayer(comp, args.layerIndex);
    if (!args.expectedLayerName || layer.name !== args.expectedLayerName) {
      throw new Error("Layer name guard failed: expected '" + args.expectedLayerName + "' at index " + args.layerIndex + ", found '" + layer.name + "'. Reinspect the composition before retrying.");
    }
    if (layer.locked) throw new Error("Refusing to remove locked layer '" + layer.name + "'. Unlock it in After Effects and retry.");
    var result = { compositionName: comp.name, layerIndex: layer.index, layerName: layer.name, removed: true };
    return withUndoGroup("After Effects MCP: Remove Layer", function () {
      layer.remove();
      return result;
    });
  }

  function removeLayers(args) {
    requireSavedProject();
    var comp = findCompositionById(args.compositionName, args.expectedCompositionId);
    if (!args.targets || !args.targets.length || args.targets.length > 200) throw new Error("Batch removal needs between 1 and 200 guarded layer targets.");
    var targets = [];
    var seen = {};
    for (var i = 0; i < args.targets.length; i++) {
      var requested = args.targets[i];
      var layer = findLayer(comp, requested.layerIndex);
      if (!requested.expectedLayerName || layer.name !== requested.expectedLayerName) {
        throw new Error("Batch removal guard failed for layer index " + requested.layerIndex + ": expected '" + requested.expectedLayerName + "', found '" + layer.name + "'. Reinspect before retrying.");
      }
      if (layer.locked) throw new Error("Batch removal includes locked layer '" + layer.name + "'. Unlock it and retry; no layers were removed.");
      if (seen[requested.layerIndex]) throw new Error("Batch removal contains duplicate layer index " + requested.layerIndex + ".");
      seen[requested.layerIndex] = true;
      targets.push({ layer: layer, index: layer.index, name: layer.name });
    }
    targets.sort(function (a, b) { return b.index - a.index; });
    return withUndoGroup("After Effects MCP: Remove Layers", function () {
      for (var removeIndex = 0; removeIndex < targets.length; removeIndex++) targets[removeIndex].layer.remove();
      var removed = [];
      for (var resultIndex = 0; resultIndex < targets.length; resultIndex++) {
        removed.push({ layerIndex: targets[resultIndex].index, layerName: targets[resultIndex].name, removed: true });
      }
      return { compositionName: comp.name, compositionId: comp.id, removedCount: removed.length, undoSteps: 1, removed: removed };
    });
  }

  function findEffect(comp, args) {
    var layer = findLayer(comp, args.layerIndex);
    if (!args.expectedLayerName || layer.name !== args.expectedLayerName) {
      throw new Error("Layer name guard failed at index " + args.layerIndex + ": expected '" + args.expectedLayerName + "', found '" + layer.name + "'. Reinspect the composition before retrying.");
    }
    var parade = layer.property("ADBE Effect Parade");
    var effect = parade && parade.property(args.effectIndex);
    if (!effect) throw new Error("No effect exists at the requested effect index.");
    if (!args.expectedEffectMatchName || effect.matchName !== args.expectedEffectMatchName) {
      throw new Error("Effect match-name guard failed at index " + args.effectIndex + ": expected '" + args.expectedEffectMatchName + "', found '" + effect.matchName + "'. Reinspect the layer before retrying.");
    }
    return { layer: layer, parade: parade, effect: effect };
  }

  function removeEffect(args) {
    requireSavedProject();
    var comp = findComposition(args.compositionName);
    var found = findEffect(comp, args);
    if (found.layer.locked) throw new Error("Refusing to remove an effect from locked layer '" + found.layer.name + "'. Unlock it in After Effects and retry.");
    var result = { compositionName: comp.name, layerIndex: found.layer.index, layerName: found.layer.name, effectIndex: args.effectIndex, effectName: found.effect.name, matchName: found.effect.matchName, removed: true };
    return withUndoGroup("After Effects MCP: Remove Effect", function () {
      found.effect.remove();
      return result;
    });
  }

  function setEffectEnabled(args) {
    requireSavedProject();
    var comp = findComposition(args.compositionName);
    var found = findEffect(comp, args);
    if (found.layer.locked) throw new Error("Refusing to change an effect on locked layer '" + found.layer.name + "'. Unlock it in After Effects and retry.");
    if (found.effect.canSetEnabled !== true) throw new Error("After Effects does not allow this effect's enabled state to be changed.");
    var previousEnabled = found.effect.enabled;
    return withUndoGroup("After Effects MCP: Set Effect Enabled", function () {
      try {
        found.effect.enabled = args.enabled;
      } catch (error) {
        throw new Error("After Effects could not change the enabled state of effect '" + found.effect.name + "': " + error.toString());
      }
      return { compositionName: comp.name, layerIndex: found.layer.index, layerName: found.layer.name, effectIndex: args.effectIndex, effectName: found.effect.name, matchName: found.effect.matchName, previousEnabled: previousEnabled, enabled: found.effect.enabled };
    });
  }

  function createComposition(args) {
    var currentProject = requireSavedProject();
    return withUndoGroup("After Effects MCP: Create Composition", function () {
      var comp = currentProject.items.addComp(
        args.name,
        args.width,
        args.height,
        args.pixelAspect || 1,
        args.duration,
        args.frameRate
      );
      if (args.backgroundColor) {
        comp.bgColor = args.backgroundColor;
      }
      return {
        id: comp.id,
        name: comp.name,
        width: comp.width,
        height: comp.height,
        duration: comp.duration,
        frameRate: comp.frameRate,
        layerCount: comp.numLayers
      };
    });
  }

  function addTextLayer(args) {
    requireSavedProject();
    var comp = findComposition(args.compositionName);
    return withUndoGroup("After Effects MCP: Add Text Layer", function () {
      var result = createTextLayerInComp(comp, args);
      delete result._layerRef;
      return result;
    });
  }

  function createTextLayerInComp(comp, args) {
    var layer = comp.layers.addText(args.text);
    if (args.layerName) layer.name = args.layerName;
    if (args.threeD) layer.threeDLayer = true;
    if (args.position) layer.property("ADBE Transform Group").property("ADBE Position").setValue(args.position);
    return { compositionName: comp.name, layerIndex: currentLayerIndex(comp, layer), layerName: layer.name, text: args.text, _layerRef: layer };
  }

  function addSolidLayer(args) {
    requireSavedProject();
    var comp = findComposition(args.compositionName);
    var color = args.color || [0, 0, 0];
    return withUndoGroup("After Effects MCP: Add Solid Layer", function () {
      var result = createSolidLayerInComp(comp, args);
      delete result._layerRef;
      return result;
    });
  }

  function createSolidLayerInComp(comp, args) {
    var color = args.color || [0, 0, 0];
    var duration = typeof args.duration === "number" ? args.duration : comp.duration;
    var startTime = typeof args.startTime === "number" ? args.startTime : 0;
    if (startTime + duration > comp.duration + 0.0001) throw new Error("Solid timing exceeds the composition duration.");
    var layer = comp.layers.addSolid(color, args.layerName || "MCP Solid", args.width, args.height, comp.pixelAspect, duration);
    layer.startTime = startTime;
    layer.inPoint = startTime;
    layer.outPoint = startTime + duration;
    if (args.threeD) layer.threeDLayer = true;
    var transform = layer.property("ADBE Transform Group");
    var position = args.position || (args.threeD ? [comp.width / 2, comp.height / 2, 0] : [comp.width / 2, comp.height / 2]);
    if ((position.length === 3) !== !!args.threeD) throw new Error("Position dimensionality must match the threeD setting.");
    if (args.anchorPoint && ((args.anchorPoint.length === 3) !== !!args.threeD)) throw new Error("Anchor-point dimensionality must match the threeD setting.");
    transform.property("ADBE Position").setValue(position);
    if (args.anchorPoint) transform.property("ADBE Anchor Point").setValue(args.anchorPoint);
    if (typeof args.opacity === "number") layer.property("ADBE Transform Group").property("ADBE Opacity").setValue(args.opacity);
    return { compositionName: comp.name, layerIndex: currentLayerIndex(comp, layer), layerName: layer.name, width: args.width, height: args.height, color: color, _layerRef: layer };
  }

  function addShapeLayer(args) {
    requireSavedProject();
    var comp = findComposition(args.compositionName);
    var color = args.color || [1, 1, 1];
    return withUndoGroup("After Effects MCP: Add Shape Layer", function () {
      var result = createShapeLayerInComp(comp, args);
      delete result._layerRef;
      return result;
    });
  }

  function createShapeLayerInComp(comp, args) {
    var color = args.color || [1, 1, 1];
    var shapeRgb = rgbColor(color);
    var duration = typeof args.duration === "number" ? args.duration : comp.duration;
    var startTime = typeof args.startTime === "number" ? args.startTime : 0;
    if (startTime + duration > comp.duration + 0.0001) throw new Error("Shape timing exceeds the composition duration.");
    var shapeType = args.shapeType || "rect";
    var layer = comp.layers.addShape();
    layer.name = args.layerName || (shapeType === "ellipse" ? "MCP Ellipse" : "MCP Shape");
    layer.startTime = startTime;
    layer.inPoint = startTime;
    layer.outPoint = startTime + duration;
    if (args.threeD) layer.threeDLayer = true;
    var root = layer.property("ADBE Root Vectors Group");
    var group = root.addProperty("ADBE Vector Group");
    var contents = group.property("ADBE Vectors Group");
    var shape;
    if (shapeType === "path") {
      shape = contents.addProperty("ADBE Vector Shape - Group");
      var path = new Shape();
      var slant = args.width * 0.25;
      path.vertices = [[-args.width / 2, args.height / 2], [-args.width / 2 + slant, -args.height / 2], [args.width / 2, -args.height / 2], [args.width / 2 - slant, args.height / 2]];
      path.closed = true;
      shape.property("ADBE Vector Shape").setValue(path);
    } else {
      shape = contents.addProperty(shapeType === "ellipse" ? "ADBE Vector Shape - Ellipse" : "ADBE Vector Shape - Rect");
      shape.property(shapeType === "ellipse" ? "ADBE Vector Ellipse Size" : "ADBE Vector Rect Size").setValue([args.width, args.height]);
      if (shapeType === "rect" && typeof args.roundness === "number") shape.property("ADBE Vector Rect Roundness").setValue(args.roundness);
    }
    var fill = contents.addProperty("ADBE Vector Graphic - Fill");
    fill.property("ADBE Vector Fill Color").setValue(shapeRgb);
    fill.property("ADBE Vector Fill Opacity").setValue((typeof args.fillOpacity === "number" ? args.fillOpacity : 100) * colorAlpha(color));
    if (args.strokeColor && typeof args.strokeWidth === "number") {
      var stroke = contents.addProperty("ADBE Vector Graphic - Stroke");
      stroke.property("ADBE Vector Stroke Color").setValue(rgbColor(args.strokeColor));
      if (args.strokeColor.length === 4) stroke.property("ADBE Vector Stroke Opacity").setValue(colorAlpha(args.strokeColor) * 100);
      stroke.property("ADBE Vector Stroke Width").setValue(args.strokeWidth);
    }
    var groupTransform = group.property("ADBE Vector Transform Group");
    groupTransform.property("ADBE Vector Position").setValue([0, 0]);
    var layerTransform = layer.property("ADBE Transform Group");
    var layerPosition = args.position || (args.threeD ? [comp.width / 2, comp.height / 2, 0] : [comp.width / 2, comp.height / 2]);
    if ((layerPosition.length === 3) !== !!args.threeD) throw new Error("Position dimensionality must match the threeD setting.");
    layerTransform.property("ADBE Position").setValue(layerPosition);
    if (typeof args.rotation === "number") layerTransform.property("ADBE Rotate Z").setValue(args.rotation);
    return { compositionName: comp.name, layerIndex: currentLayerIndex(comp, layer), layerName: layer.name, shapeType: shapeType, width: args.width, height: args.height, color: color, _layerRef: layer };
  }

  function addCamera(args) {
    requireSavedProject();
    var comp = findComposition(args.compositionName);
    return withUndoGroup("After Effects MCP: Add Camera", function () {
      var camera = null;
      try {
        camera = comp.layers.addCamera(args.name, [comp.width / 2, comp.height / 2]);
        var transform = camera.property("ADBE Transform Group");
        transform.property("ADBE Position").setValue(args.position);
        transform.property("ADBE Anchor Point").setValue(args.pointOfInterest);
        var options = camera.property(3);
        if (!options || options.matchName !== "ADBE Camera Options Group") {
          throw new Error("After Effects did not expose the expected Camera Options group.");
        }
        var zoom = options.property(1);
        var depthOfField = options.property(2);
        var focusDistance = options.property(3);
        if (zoom.matchName !== "ADBE Camera Zoom" || depthOfField.matchName !== "ADBE Camera Depth of Field" || focusDistance.matchName !== "ADBE Camera Focus Distance") {
          throw new Error("After Effects exposed unexpected Camera Options properties.");
        }
        zoom.setValue(args.zoom);
        depthOfField.setValue(args.depthOfField ? 1 : 0);
        focusDistance.setValue(args.focusDistance);
        return { compositionName: comp.name, layerIndex: currentLayerIndex(comp, camera), layerName: camera.name, cameraType: "one-node" };
      } catch (error) {
        if (camera) {
          try { camera.remove(); } catch (ignoredCameraCleanup) {}
        }
        throw error;
      }
    });
  }

  function duplicateComposition(args) {
    var currentProject = requireSavedProject();
    var source = findComposition(args.compositionName);
    for (var i = 1; i <= currentProject.numItems; i++) {
      if (currentProject.item(i) instanceof CompItem && currentProject.item(i).name === args.newName) throw new Error("A composition named '" + args.newName + "' already exists.");
    }
    return withUndoGroup("After Effects MCP: Duplicate Composition", function () {
      var copy = source.duplicate();
      copy.name = args.newName;
      return { id: copy.id, sourceCompositionName: source.name, compositionName: copy.name, width: copy.width, height: copy.height, duration: copy.duration, frameRate: copy.frameRate, layerCount: copy.numLayers };
    });
  }

  function findCompositionById(name, id) {
    var currentProject = project();
    for (var i = 1; i <= currentProject.numItems; i++) {
      var item = currentProject.item(i);
      if (item instanceof CompItem && item.id === id && item.name === name) return item;
    }
    throw new Error("Composition guard failed: no composition matches both name '" + name + "' and id " + id + ". Reinspect the project before retrying.");
  }

  function setCompositionResolution(args) {
    requireSavedProject();
    var comp = findCompositionById(args.compositionName, args.expectedCompositionId);
    var factors = { Full: [1, 1], Half: [2, 2], Third: [3, 3], Quarter: [4, 4] };
    var target = factors[args.resolution];
    if (!target) throw new Error("Resolution must be Full, Half, Third, or Quarter.");
    var originalWidth = comp.width;
    var originalHeight = comp.height;
    return withUndoGroup("After Effects MCP: Set Composition Resolution", function () {
      comp.resolutionFactor = target;
      var actual = comp.resolutionFactor;
      if (actual[0] !== target[0] || actual[1] !== target[1]) {
        throw new Error("After Effects did not apply the requested composition resolution.");
      }
      if (comp.width !== originalWidth || comp.height !== originalHeight) {
        throw new Error("Composition resolution change unexpectedly altered its dimensions.");
      }
      return {
        compositionName: comp.name,
        compositionId: comp.id,
        resolution: args.resolution,
        resolutionFactor: [actual[0], actual[1]],
        width: comp.width,
        height: comp.height,
        undoSteps: 1
      };
    });
  }

  function editLayers(args) {
    requireSavedProject();
    var comp = findCompositionById(args.compositionName, args.expectedCompositionId);
    if (!(args.targets instanceof Array) || args.targets.length < 1 || args.targets.length > 200) {
      throw new Error("A batch layer edit needs between 1 and 200 guarded targets.");
    }
    if (!(args.operations instanceof Array) || args.operations.length < 1 || args.operations.length > 50) {
      throw new Error("A batch layer edit needs between 1 and 50 operations.");
    }

    var targets = [];
    var seen = {};
    for (var targetIndex = 0; targetIndex < args.targets.length; targetIndex++) {
      var requested = args.targets[targetIndex];
      if (!requested || typeof requested.layerIndex !== "number" || requested.layerIndex % 1 !== 0) {
        throw new Error("Batch target " + (targetIndex + 1) + " needs an integer layer index.");
      }
      if (seen[requested.layerIndex]) throw new Error("Batch layer edit contains duplicate layer index " + requested.layerIndex + ".");
      seen[requested.layerIndex] = true;
      var layer = findLayer(comp, requested.layerIndex);
      if (!requested.expectedLayerName || layer.name !== requested.expectedLayerName) {
        throw new Error("Layer name guard failed at index " + requested.layerIndex + ": expected '" + requested.expectedLayerName + "', found '" + layer.name + "'. Reinspect the composition before retrying.");
      }
      if (layer.locked) throw new Error("Batch layer edit includes locked layer '" + layer.name + "'. Unlock it and retry; no changes were made.");
      var effectParade = layer.property("ADBE Effect Parade");
      var effectCounts = {};
      if (effectParade) {
        for (var effectIndex = 1; effectIndex <= effectParade.numProperties; effectIndex++) {
          var existingEffect = effectParade.property(effectIndex);
          effectCounts[existingEffect.matchName] = (effectCounts[existingEffect.matchName] || 0) + 1;
        }
      }
      targets.push({ layer: layer, effectParade: effectParade, effectCounts: effectCounts, addedEffects: {} });
    }

    // Validate the entire layer/effect plan before opening the Undo group.
    for (var operationIndex = 0; operationIndex < args.operations.length; operationIndex++) {
      var operation = args.operations[operationIndex];
      if (!operation || typeof operation.type !== "string") throw new Error("Batch operation " + (operationIndex + 1) + " has no supported type.");
      if (operation.type === "applyEffect") {
        if (typeof operation.effectMatchName !== "string" || !operation.effectMatchName) throw new Error("Apply-effect operation " + (operationIndex + 1) + " needs an exact effect match name.");
        for (var applyTargetIndex = 0; applyTargetIndex < targets.length; applyTargetIndex++) {
          var applyTarget = targets[applyTargetIndex];
          if (!applyTarget.effectParade) throw new Error("Layer '" + applyTarget.layer.name + "' does not support effects.");
          applyTarget.effectCounts[operation.effectMatchName] = (applyTarget.effectCounts[operation.effectMatchName] || 0) + 1;
          applyTarget.addedEffects[operation.effectMatchName] = (applyTarget.addedEffects[operation.effectMatchName] || 0) + 1;
        }
      } else if (operation.type === "removeEffect") {
        if (typeof operation.effectMatchName !== "string" || !operation.effectMatchName) throw new Error("Remove-effect operation " + (operationIndex + 1) + " needs an exact effect match name.");
        var expectedEffectCount = typeof operation.expectedCountPerLayer === "number" ? operation.expectedCountPerLayer : 1;
        if (expectedEffectCount < 1 || expectedEffectCount > 32 || expectedEffectCount % 1 !== 0) throw new Error("Remove-effect operation " + (operationIndex + 1) + " has an invalid expectedCountPerLayer.");
        for (var removeTargetIndex = 0; removeTargetIndex < targets.length; removeTargetIndex++) {
          var removeTarget = targets[removeTargetIndex];
          var actualEffectCount = removeTarget.effectCounts[operation.effectMatchName] || 0;
          if (actualEffectCount !== expectedEffectCount) {
            throw new Error("Effect guard failed on layer '" + removeTarget.layer.name + "': expected " + expectedEffectCount + " instance(s) of '" + operation.effectMatchName + "', found " + actualEffectCount + ". No changes were made.");
          }
          removeTarget.effectCounts[operation.effectMatchName] = 0;
          removeTarget.addedEffects[operation.effectMatchName] = 0;
        }
      } else if (operation.type === "setEffectEnabled") {
        if (typeof operation.effectMatchName !== "string" || !operation.effectMatchName || typeof operation.enabled !== "boolean") {
          throw new Error("Set-effect-enabled operation " + (operationIndex + 1) + " needs an exact effect match name and a boolean enabled value.");
        }
        var enabledExpectedCount = typeof operation.expectedCountPerLayer === "number" ? operation.expectedCountPerLayer : 1;
        for (var enabledTargetIndex = 0; enabledTargetIndex < targets.length; enabledTargetIndex++) {
          var enabledTarget = targets[enabledTargetIndex];
          var enabledEffectCount = enabledTarget.effectCounts[operation.effectMatchName] || 0;
          if (enabledEffectCount !== enabledExpectedCount) throw new Error("Effect guard failed on layer '" + enabledTarget.layer.name + "': expected " + enabledExpectedCount + " instance(s) of '" + operation.effectMatchName + "', found " + enabledEffectCount + ".");
          if (!enabledTarget.addedEffects[operation.effectMatchName]) {
            var enabledParade = enabledTarget.layer.property("ADBE Effect Parade");
            for (var enabledCheckIndex = 1; enabledParade && enabledCheckIndex <= enabledParade.numProperties; enabledCheckIndex++) {
              var enabledCheckEffect = enabledParade.property(enabledCheckIndex);
              if (enabledCheckEffect.matchName === operation.effectMatchName && enabledCheckEffect.canSetEnabled !== true) {
                throw new Error("After Effects does not allow the enabled state of '" + operation.effectMatchName + "' to be changed on layer '" + enabledTarget.layer.name + "'.");
              }
            }
          }
        }
      } else if (operation.type === "setEffectParameter") {
        if (typeof operation.effectMatchName !== "string" || !operation.effectMatchName || !(operation.propertyPath instanceof Array) || operation.propertyPath.length < 1 || operation.propertyPath.length > 8) {
          throw new Error("Set-effect-parameter operation " + (operationIndex + 1) + " needs an exact effect match name and a property path.");
        }
        for (var parameterTargetIndex = 0; parameterTargetIndex < targets.length; parameterTargetIndex++) {
          var parameterTarget = targets[parameterTargetIndex];
          var parameterEffectCount = parameterTarget.effectCounts[operation.effectMatchName] || 0;
          if (parameterEffectCount !== 1) throw new Error("Effect guard failed on layer '" + parameterTarget.layer.name + "': expected exactly one '" + operation.effectMatchName + "' effect for parameter editing, found " + parameterEffectCount + ".");
          if (!parameterTarget.addedEffects[operation.effectMatchName]) {
            var existingParameterEffect = findEffectByMatchName(parameterTarget.layer, operation.effectMatchName);
            var existingParameter = existingParameterEffect && resolvePropertyPath(existingParameterEffect, operation.propertyPath);
            if (!existingParameter || !(existingParameter instanceof Property)) throw new Error("Effect parameter path was not found on layer '" + parameterTarget.layer.name + "'.");
            validatePropertyValue(existingParameter, operation.value, "effect parameter");
          }
        }
      } else if (operation.type === "setExpression") {
        if (typeof operation.property !== "string" || !operation.property || typeof operation.expression !== "string" || operation.expression.length > 4000) {
          throw new Error("Set-expression operation " + (operationIndex + 1) + " needs a property path and an expression no longer than 4000 characters.");
        }
        var expressionPath = operation.property.split("/");
        if (expressionPath.length > 8) throw new Error("Expression property paths can contain at most 8 segments.");
        for (var expressionTargetIndex = 0; expressionTargetIndex < targets.length; expressionTargetIndex++) {
          validateBatchExpressionTarget(targets[expressionTargetIndex], expressionPath, operation.expression);
        }
      } else {
        throw new Error("Batch operation " + (operationIndex + 1) + " has unsupported type '" + operation.type + "'.");
      }
    }

    var results = [];
    for (var resultTargetIndex = 0; resultTargetIndex < targets.length; resultTargetIndex++) {
      results.push({ layer: targets[resultTargetIndex].layer, operations: [] });
    }
    var completedOperationCount = 0;
    return withUndoGroup("After Effects MCP: Batch Edit Layers", function () {
      for (var applyOperationIndex = 0; applyOperationIndex < args.operations.length; applyOperationIndex++) {
        var applyOperation = args.operations[applyOperationIndex];
        for (var applyLayerIndex = 0; applyLayerIndex < targets.length; applyLayerIndex++) {
          var applyLayer = targets[applyLayerIndex].layer;
          try {
            var operationResult;
            if (applyOperation.type === "applyEffect") {
              operationResult = applyEffectToLayer(comp, applyLayer, { matchName: applyOperation.effectMatchName, parameters: applyOperation.parameters });
            } else if (applyOperation.type === "removeEffect") {
              operationResult = removeEffectsByMatchName(applyLayer, applyOperation.effectMatchName, applyOperation.expectedCountPerLayer || 1);
            } else if (applyOperation.type === "setEffectEnabled") {
              operationResult = setEffectEnabledOnLayer(applyLayer, applyOperation.effectMatchName, applyOperation.expectedCountPerLayer || 1, applyOperation.enabled);
            } else if (applyOperation.type === "setEffectParameter") {
              operationResult = setEffectParameterOnLayer(applyLayer, applyOperation.effectMatchName, applyOperation.propertyPath, applyOperation.value);
            } else {
              operationResult = setExpressionOnLayer(comp, applyLayer, applyOperation.property.split("/"), applyOperation.expression);
            }
            results[applyLayerIndex].operations.push({ type: applyOperation.type, result: operationResult });
            completedOperationCount++;
          } catch (error) {
            throw new Error("Batch layer edit stopped at operation " + (applyOperationIndex + 1) + " of " + args.operations.length + " on layer '" + applyLayer.name + "' after " + completedOperationCount + " operation(s). Completed changes are in one Undo group; press Undo once to revert the whole batch. Cause: " + error.toString());
          }
        }
      }
      var layerResults = [];
      for (var finalTargetIndex = 0; finalTargetIndex < results.length; finalTargetIndex++) {
        var finalItem = results[finalTargetIndex];
        layerResults.push({ layerIndex: currentLayerIndex(comp, finalItem.layer), layerName: finalItem.layer.name, operations: finalItem.operations });
      }
      return { compositionName: comp.name, compositionId: comp.id, targetCount: results.length, operationCount: args.operations.length, completedOperationCount: completedOperationCount, undoSteps: 1, layers: layerResults };
    });
  }

  function findEffectByMatchName(layer, matchName) {
    var parade = layer.property("ADBE Effect Parade");
    if (!parade) return null;
    var found = null;
    for (var i = 1; i <= parade.numProperties; i++) {
      var effect = parade.property(i);
      if (effect.matchName === matchName) {
        if (found) throw new Error("More than one effect matches '" + matchName + "' on layer '" + layer.name + "'.");
        found = effect;
      }
    }
    return found;
  }

  function removeEffectsByMatchName(layer, matchName, expectedCount) {
    var parade = layer.property("ADBE Effect Parade");
    if (!parade) throw new Error("Layer '" + layer.name + "' does not support effects.");
    var matches = [];
    for (var i = parade.numProperties; i >= 1; i--) {
      var effect = parade.property(i);
      if (effect.matchName === matchName) matches.push(i);
    }
    if (matches.length !== expectedCount) throw new Error("Effect guard changed during execution on layer '" + layer.name + "': expected " + expectedCount + " '" + matchName + "' effect(s), found " + matches.length + ".");
    // Indexed-group mutations can invalidate sibling Property references.
    // Descending indices remain stable; reacquire each effect immediately.
    for (var removeIndex = 0; removeIndex < matches.length; removeIndex++) {
      layer.property("ADBE Effect Parade").property(matches[removeIndex]).remove();
    }
    return { removedCount: matches.length, effectMatchName: matchName };
  }

  function setEffectParameterOnLayer(layer, matchName, propertyPath, value) {
    var effect = findEffectByMatchName(layer, matchName);
    if (!effect) throw new Error("Effect '" + matchName + "' was not found on layer '" + layer.name + "'.");
    var property = resolvePropertyPath(effect, propertyPath);
    if (!(property instanceof Property)) throw new Error("The selected effect path is not a settable property.");
    validatePropertyValue(property, value, "effect parameter");
    property.setValue(value);
    return { effectName: effect.name, effectMatchName: effect.matchName, propertyName: property.name, value: value };
  }

  function setEffectEnabledOnLayer(layer, matchName, expectedCount, enabled) {
    var parade = layer.property("ADBE Effect Parade");
    if (!parade) throw new Error("Layer '" + layer.name + "' does not support effects.");
    var matches = [];
    for (var i = 1; i <= parade.numProperties; i++) {
      var effect = parade.property(i);
      if (effect.matchName === matchName) matches.push(effect);
    }
    if (matches.length !== expectedCount) throw new Error("Effect guard changed during execution on layer '" + layer.name + "': expected " + expectedCount + " '" + matchName + "' effect(s), found " + matches.length + ".");
    var changes = [];
    for (var effectIndex = 0; effectIndex < matches.length; effectIndex++) {
      var targetEffect = matches[effectIndex];
      if (targetEffect.canSetEnabled !== true) throw new Error("After Effects does not allow this effect's enabled state to be changed.");
      var previousEnabled = targetEffect.enabled;
      targetEffect.enabled = enabled;
      changes.push({ effectName: targetEffect.name, effectMatchName: targetEffect.matchName, previousEnabled: previousEnabled, enabled: targetEffect.enabled });
    }
    return { effects: changes };
  }

  function validateExpressionTarget(property, expression) {
    if (typeof expression !== "string" || expression.length > 4000) throw new Error("An expression must be a string no longer than 4000 characters.");
    if (!(property instanceof Property)) throw new Error("Expressions can only be set on a single After Effects property.");
    if (property.canSetExpression !== true) throw new Error("After Effects does not allow an expression on property '" + property.name + "'.");
  }

  function validateBatchExpressionTarget(target, propertyPath, expression) {
    var root = target.layer.property(propertyPath[0]);
    if (root && root.matchName === "ADBE Effect Parade" && propertyPath.length > 2) {
      var effectSegment = propertyPath[1];
      var currentEffect = root.property(effectSegment);
      var matchName = target.addedEffects[effectSegment] ? effectSegment : (currentEffect ? currentEffect.matchName : null);
      if (!matchName || !target.effectCounts[matchName]) {
        throw new Error("Expression targets a missing or earlier-removed effect on layer '" + target.layer.name + "'. No changes were made.");
      }
      if (target.effectCounts[matchName] !== 1) {
        throw new Error("Expression effect path is ambiguous on layer '" + target.layer.name + "': expected exactly one '" + matchName + "' effect. No changes were made.");
      }
      if (target.addedEffects[matchName]) {
        if (effectSegment !== matchName) throw new Error("For an effect applied earlier in this batch, use its exact match name in the expression path, such as 'ADBE Effect Parade/" + matchName + "/<parameter>'. No changes were made.");
        // Its parameter tree exists only after application. The exact match name
        // remains stable even if the old effect was renamed before replacement.
        return;
      }
    }
    var property = resolvePropertyPath(target.layer, propertyPath);
    validateExpressionTarget(property, expression);
  }

  function setExpressionOnLayer(comp, layer, propertyPath, expression) {
    if (!(propertyPath instanceof Array) || propertyPath.length < 1 || propertyPath.length > 8) throw new Error("Expression property paths need between 1 and 8 segments.");
    var property = resolvePropertyPath(layer, propertyPath);
    validateExpressionTarget(property, expression);
    property.expression = expression;
    return { compositionName: comp.name, layerIndex: layer.index, layerName: layer.name, propertyName: property.name, expressionEnabled: property.expressionEnabled, expressionError: property.expressionError || null };
  }

  function collectShapeProperties(group, matchName, output, depth) {
    if (!group || depth > 12 || output.length >= 200) return;
    for (var i = 1; i <= group.numProperties && output.length < 200; i++) {
      var item = group.property(i);
      if (item.matchName === matchName && item instanceof Property) output.push(item);
      else if (item instanceof PropertyGroup) collectShapeProperties(item, matchName, output, depth + 1);
    }
  }

  function prepareLayerEditStep(comp, step, stepNumber) {
    var hasContains = typeof step.nameContains === "string" && step.nameContains.length > 0;
    var hasExactName = typeof step.exactName === "string" && step.exactName.length > 0;
    if (hasContains === hasExactName) throw new Error("Edit step " + stepNumber + " must specify exactly one selector: nameContains or exactName.");
    var filter = hasContains ? step.nameContains.toLowerCase() : null;
    if (typeof step.expectedMatchCount !== "number" || step.expectedMatchCount < 1 || step.expectedMatchCount % 1 !== 0) {
      throw new Error("Edit step " + stepNumber + " needs a positive expectedMatchCount.");
    }
    var hasOperation = step.shapeRoundness !== undefined || step.fillColor !== undefined || step.position !== undefined || step.opacity !== undefined;
    if (!hasOperation) throw new Error("Edit step " + stepNumber + " must specify at least one property to change.");
    var matched = [];
    for (var i = 1; i <= comp.numLayers; i++) {
      var layer = comp.layer(i);
      if (hasExactName ? layer.name === step.exactName : layer.name.toLowerCase().indexOf(filter) >= 0) matched.push(layer);
    }
    if (matched.length !== step.expectedMatchCount) {
      var selectorLabel = hasExactName ? "exactName '" + step.exactName + "'" : "nameContains '" + step.nameContains + "'";
      throw new Error("Edit step " + stepNumber + " matched " + matched.length + " layer(s) for " + selectorLabel + "; expected " + step.expectedMatchCount + ". Reinspect the layer list before retrying.");
    }
    var updates = [];
    var layerResults = [];
    for (var layerIndex = 0; layerIndex < matched.length; layerIndex++) {
      var target = matched[layerIndex];
      if (target.locked) throw new Error("Edit step " + stepNumber + " matched locked layer '" + target.name + "'. Unlock it and retry.");
      var changed = [];
      var transform = target.property("ADBE Transform Group");
      if (step.position !== undefined) {
        if ((step.position.length === 3) !== !!target.threeDLayer) throw new Error("Position dimensionality does not match layer '" + target.name + "'.");
        var positionProperty = transform.property("ADBE Position");
        var normalizedPosition = normalizeLayerPosition(target, positionProperty, step.position, "position");
        validatePropertyValue(positionProperty, normalizedPosition, "position");
        updates.push({ property: positionProperty, value: normalizedPosition, layer: target });
        changed.push("position");
      }
      if (step.opacity !== undefined) {
        var opacityProperty = transform.property("ADBE Opacity");
        validatePropertyValue(opacityProperty, step.opacity, "opacity");
        updates.push({ property: opacityProperty, value: step.opacity, layer: target });
        changed.push("opacity");
      }
      if (step.shapeRoundness !== undefined || step.fillColor !== undefined) {
        if (!(target instanceof ShapeLayer)) throw new Error("Shape fill and roundness edits can only target shape layers; '" + target.name + "' is not a shape layer.");
        var root = target.property("ADBE Root Vectors Group");
        if (step.shapeRoundness !== undefined) {
          var roundnessProperties = [];
          collectShapeProperties(root, "ADBE Vector Rect Roundness", roundnessProperties, 0);
          if (roundnessProperties.length === 0) throw new Error("No rectangle roundness property exists on matched shape layer '" + target.name + "'.");
          for (var roundnessIndex = 0; roundnessIndex < roundnessProperties.length; roundnessIndex++) {
            validatePropertyValue(roundnessProperties[roundnessIndex], step.shapeRoundness, "shape roundness");
            updates.push({ property: roundnessProperties[roundnessIndex], value: step.shapeRoundness, layer: target });
          }
          changed.push("shapeRoundness");
        }
        if (step.fillColor !== undefined) {
          var fillProperties = [];
          collectShapeProperties(root, "ADBE Vector Fill Color", fillProperties, 0);
          if (fillProperties.length === 0) throw new Error("No fill color property exists on matched shape layer '" + target.name + "'.");
          var editRgba = rgbColor(step.fillColor);
          for (var fillIndex = 0; fillIndex < fillProperties.length; fillIndex++) {
            validatePropertyValue(fillProperties[fillIndex], editRgba, "fill color");
            updates.push({ property: fillProperties[fillIndex], value: editRgba, layer: target });
          }
          if (step.fillColor.length === 4) {
            var fillOpacityProperties = [];
            collectShapeProperties(root, "ADBE Vector Fill Opacity", fillOpacityProperties, 0);
            for (var alphaIndex = 0; alphaIndex < fillOpacityProperties.length; alphaIndex++) {
              var alphaOpacity = colorAlpha(step.fillColor) * 100;
              validatePropertyValue(fillOpacityProperties[alphaIndex], alphaOpacity, "fill alpha");
              updates.push({ property: fillOpacityProperties[alphaIndex], value: alphaOpacity, layer: target });
            }
          }
          changed.push("fillColor");
        }
      }
      layerResults.push({ layer: target, changed: changed });
    }
    step._preparedUpdates = updates;
    step._preparedLayers = layerResults;
  }

  function applyLayerEditStep(comp, step) {
    var updates = step._preparedUpdates || [];
    for (var i = 0; i < updates.length; i++) updates[i].property.setValue(updates[i].value);
    var layers = [];
    for (var layerIndex = 0; layerIndex < step._preparedLayers.length; layerIndex++) {
      var item = step._preparedLayers[layerIndex];
      layers.push({ layerIndex: currentLayerIndex(comp, item.layer), layerName: item.layer.name, changed: item.changed, _layerRef: item.layer });
    }
    return { compositionName: comp.name, layerCount: layers.length, changedPropertyCount: updates.length, layers: layers };
  }

  function validateCreationStep(comp, step, index) {
    if (!step || (step.type !== "text" && step.type !== "solid" && step.type !== "shape" && step.type !== "editLayers")) {
      throw new Error("Script step " + index + " has an unsupported type. Allowed types are text, solid, shape, and editLayers.");
    }
    if (step.type === "editLayers") {
      prepareLayerEditStep(comp, step, index);
    } else if (step.type === "text") {
      if (typeof step.text !== "string" || !step.text || step.text.length > 10000) throw new Error("Text step " + index + " needs 1 to 10000 characters.");
      if (step.position && ((step.position.length === 3) !== !!step.threeD)) throw new Error("Text step " + index + " position dimensionality must match threeD.");
    } else {
      if (!step.size || step.size.length !== 2 || !isFinite(step.size[0]) || !isFinite(step.size[1]) || step.size[0] < 1 || step.size[1] < 1 || step.size[0] > 30000 || step.size[1] > 30000) {
        throw new Error("Script step " + index + " size must contain two values from 1 to 30000.");
      }
      var duration = typeof step.duration === "number" ? step.duration : comp.duration;
      var startTime = typeof step.startTime === "number" ? step.startTime : 0;
      if (startTime < 0 || duration <= 0 || startTime + duration > comp.duration + 0.0001) throw new Error("Script step " + index + " timing exceeds the composition duration.");
      if (step.position && ((step.position.length === 3) !== !!step.threeD)) throw new Error("Script step " + index + " position dimensionality must match threeD.");
      if (step.type === "solid" && step.anchorPoint && ((step.anchorPoint.length === 3) !== !!step.threeD)) throw new Error("Solid step " + index + " anchor-point dimensionality must match threeD.");
      var color = step.type === "solid" ? step.color : step.fillColor;
      if (!color || (color.length !== 3 && color.length !== 4)) throw new Error("Script step " + index + " needs an RGB or RGBA color.");
      for (var colorIndex = 0; colorIndex < color.length; colorIndex++) {
        if (!isFinite(color[colorIndex]) || color[colorIndex] < 0 || color[colorIndex] > 1) throw new Error("Script step " + index + " color values must be from 0 to 1.");
      }
    }
  }

  function runScript(args) {
    requireSavedProject();
    var comp = findCompositionById(args.compositionName, args.expectedCompositionId);
    if (!args.steps || !args.steps.length || args.steps.length > 50) throw new Error("A creation batch must contain between 1 and 50 steps.");
    for (var validationIndex = 0; validationIndex < args.steps.length; validationIndex++) {
      validateCreationStep(comp, args.steps[validationIndex], validationIndex + 1);
    }
    var results = [];
    return withUndoGroup("After Effects MCP: Run Creation Batch", function () {
      for (var stepIndex = 0; stepIndex < args.steps.length; stepIndex++) {
        var step = args.steps[stepIndex];
        try {
          var result;
          if (step.type === "editLayers") result = applyLayerEditStep(comp, step);
          else if (step.type === "text") result = createTextLayerInComp(comp, step);
          else if (step.type === "solid") result = createSolidLayerInComp(comp, {
            layerName: step.layerName, width: step.size[0], height: step.size[1], color: step.color,
            opacity: step.opacity, position: step.position, anchorPoint: step.anchorPoint,
            startTime: step.startTime, duration: step.duration, threeD: step.threeD
          });
          else result = createShapeLayerInComp(comp, {
            shapeType: step.shape, layerName: step.layerName, width: step.size[0], height: step.size[1],
            roundness: step.roundness, color: step.fillColor, fillOpacity: step.fillOpacity,
            strokeColor: step.strokeColor, strokeWidth: step.strokeWidth, position: step.position,
            rotation: step.rotation, startTime: step.startTime, duration: step.duration, threeD: step.threeD
          });
          result.step = stepIndex + 1;
          result.type = step.type;
          if (result._layerRef) result.layerIndex = currentLayerIndex(comp, result._layerRef);
          results.push(result);
        } catch (error) {
          throw new Error("Creation batch stopped at step " + (stepIndex + 1) + " of " + args.steps.length + " after " + results.length + " completed step(s). Any completed changes are in one Undo group; press Undo once to revert the entire batch. Cause: " + error.toString());
        }
      }
      for (var finalResultIndex = 0; finalResultIndex < results.length; finalResultIndex++) {
        if (results[finalResultIndex]._layerRef) {
          results[finalResultIndex].layerIndex = currentLayerIndex(comp, results[finalResultIndex]._layerRef);
          delete results[finalResultIndex]._layerRef;
        }
        if (results[finalResultIndex].layers) {
          for (var finalLayerIndex = 0; finalLayerIndex < results[finalResultIndex].layers.length; finalLayerIndex++) {
            var finalLayer = results[finalResultIndex].layers[finalLayerIndex];
            if (finalLayer._layerRef) {
              finalLayer.layerIndex = currentLayerIndex(comp, finalLayer._layerRef);
              delete finalLayer._layerRef;
            }
          }
        }
      }
      return {
        compositionName: comp.name,
        compositionId: comp.id,
        completedStepCount: results.length,
        expectedStepCount: args.steps.length,
        undoSteps: 1,
        results: results
      };
    });
  }

  function duplicateLayer(args) {
    var currentProject = requireSavedProject();
    var comp = findComposition(args.compositionName);
    var source = findLayer(comp, args.layerIndex);
    if (!args.expectedLayerName || source.name !== args.expectedLayerName) {
      throw new Error("Layer name guard failed: expected '" + args.expectedLayerName + "' at index " + args.layerIndex + ", found '" + source.name + "'. Reinspect the composition before retrying.");
    }
    var sourceLayerIndexBeforeDuplicate = currentLayerIndex(comp, source);
    if (args.newName !== undefined && (typeof args.newName !== "string" || !args.newName || args.newName.length > 200)) {
      throw new Error("newName must contain 1 to 200 characters.");
    }
    return withUndoGroup("After Effects MCP: Duplicate Layer", function () {
      var copy = source.duplicate();
      if (args.newName) copy.name = args.newName;
      return {
        compositionName: comp.name,
        sourceLayerIndex: sourceLayerIndexBeforeDuplicate,
        sourceLayerName: source.name,
        layerIndex: copy.index,
        layerName: copy.name,
        layerType: copy.matchName
      };
    });
  }

  function resolvePropertyPath(layer, path) {
    var current = layer;
    for (var i = 0; i < path.length; i++) {
      current = current.property(path[i]);
      if (!current) throw new Error("Property path was not found at segment " + i + ".");
    }
    return current;
  }

  function setExpression(args) {
    requireSavedProject();
    var comp = findComposition(args.compositionName);
    var layer = findLayer(comp, args.layerIndex);
    var propertyPath = args.propertyPath || String(args.property || "").split("/");
    return withUndoGroup("After Effects MCP: Set Expression", function () {
      return setExpressionOnLayer(comp, layer, propertyPath, args.expression);
    });
  }

  function removeExpression(args) {
    requireSavedProject();
    var comp = findComposition(args.compositionName);
    var layer = findLayer(comp, args.layerIndex);
    if (!args.expectedLayerName || layer.name !== args.expectedLayerName) {
      throw new Error("Layer name guard failed: expected '" + args.expectedLayerName + "' at index " + args.layerIndex + ", found '" + layer.name + "'. Reinspect the composition before retrying.");
    }
    var propertyPath = String(args.property || "").split("/");
    var property = resolvePropertyPath(layer, propertyPath);
    if (!(property instanceof Property)) throw new Error("Expressions can only be removed from a single After Effects property.");
    if (!property.expression) {
      return {
        compositionName: comp.name,
        layerIndex: layer.index,
        layerName: layer.name,
        propertyName: property.name,
        cleared: false,
        alreadyClear: true,
        expressionEnabled: property.expressionEnabled,
        expressionError: property.expressionError || null
      };
    }
    return withUndoGroup("After Effects MCP: Remove Expression", function () {
      property.expression = "";
      if (property.expression) throw new Error("After Effects did not clear the expression.");
      return {
        compositionName: comp.name,
        layerIndex: layer.index,
        layerName: layer.name,
        propertyName: property.name,
        cleared: true,
        alreadyClear: false,
        expressionEnabled: property.expressionEnabled,
        expressionError: property.expressionError || null
      };
    });
  }

  function applyEffectToLayer(comp, layer, args) {
    var effects = layer.property("ADBE Effect Parade");
    if (!effects) throw new Error("This layer does not support effects.");
    var effect = effects.addProperty(args.matchName);
    if (!effect) throw new Error("After Effects could not apply effect matchName '" + args.matchName + "'. Check that the effect is installed and available.");
    var applied = {};
    try {
      if (args.parameters) {
        for (var parameterName in args.parameters) {
          if (!args.parameters.hasOwnProperty(parameterName)) continue;
          if (countNamedProperties(effect, parameterName, 0) > 1) throw new Error("Effect parameter '" + parameterName + "' is ambiguous; set it afterward using an explicit parameter path.");
          var parameter = findNamedProperty(effect, parameterName, 0);
          if (!parameter || !(parameter instanceof Property)) throw new Error("Effect parameter '" + parameterName + "' was not found.");
          validatePropertyValue(parameter, args.parameters[parameterName], "effect parameter " + parameterName);
          parameter.setValue(args.parameters[parameterName]);
          applied[parameterName] = args.parameters[parameterName];
        }
      }
    } catch (parameterError) {
      effect.remove();
      throw parameterError;
    }
    return { compositionName: comp.name, layerIndex: layer.index, layerName: layer.name, effectName: effect.name, matchName: effect.matchName, effectIndex: effect.propertyIndex, appliedParameters: applied };
  }

  function applyEffect(args) {
    requireSavedProject();
    var comp = findComposition(args.compositionName);
    var layer = findLayer(comp, args.layerIndex);
    return withUndoGroup("After Effects MCP: Apply Effect", function () {
      return applyEffectToLayer(comp, layer, args);
    });
  }

  function findNamedProperty(group, name, depth) {
    if (depth > 5 || !group || !group.numProperties) return null;
    for (var i = 1; i <= group.numProperties; i++) {
      var item = group.property(i);
      if (item.name === name || item.matchName === name) return item;
      if (item instanceof PropertyGroup) {
        var found = findNamedProperty(item, name, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  function countNamedProperties(group, name, depth) {
    if (depth > 5 || !group || !group.numProperties) return 0;
    var count = 0;
    for (var i = 1; i <= group.numProperties; i++) {
      var item = group.property(i);
      if (item.name === name || item.matchName === name) count++;
      if (item instanceof PropertyGroup) count += countNamedProperties(item, name, depth + 1);
    }
    return count;
  }

  function setEffectParameter(args) {
    requireSavedProject();
    var comp = findComposition(args.compositionName);
    var layer = findLayer(comp, args.layerIndex);
    var effects = layer.property("ADBE Effect Parade");
    var effect = effects && effects.property(args.effectIndex);
    if (!effect) throw new Error("No effect exists at the requested effect index.");
    var property = resolvePropertyPath(effect, args.propertyPath);
    if (!(property instanceof Property)) throw new Error("The selected effect path is not a settable property.");
    validatePropertyValue(property, args.value, "effect parameter");
    return withUndoGroup("After Effects MCP: Set Effect Parameter", function () {
      property.setValue(args.value);
      return { compositionName: comp.name, layerIndex: layer.index, effectName: effect.name, parameterName: property.name, value: args.value };
    });
  }

  function saveProjectVersion() {
    var currentProject = requireSavedProject();
    var source = currentProject.file;
    var sourcePath = source.fsName;
    var folder = source.parent;
    var stem = source.name.replace(/\.aep$/i, "");
    var match = /^(.*?)(?:_v(\d+))?$/i.exec(stem);
    var base = match[1];
    var version = match[2] ? parseInt(match[2], 10) + 1 : 2;
    var candidate;
    do {
      candidate = new File(folder.fsName + "/" + base + "_v" + version + ".aep");
      if (candidate.exists) version++;
    } while (candidate.exists && version < 10000);
    if (version >= 10000) throw new Error("Could not find an unused project version name.");
    currentProject.save(candidate);
    return { savedPath: candidate.fsName, sourcePath: sourcePath, version: version, overwritten: false };
  }

  function saveProjectAs(args) {
    var currentProject = requireSavedProject();
    var source = currentProject.file;
    var sourcePath = source.fsName;
    var destination = new File(args.path);
    var parentPath = destination.parent.fsName.replace(/\\/g, "/");
    var sourceFolder = source.parent.fsName.replace(/\\/g, "/");
    if (parentPath !== sourceFolder) throw new Error("The new project version must be saved beside the current project.");
    if (!/\.aep$/i.test(destination.name)) throw new Error("The new project path must end in .aep.");
    if (destination.exists) throw new Error("Refusing to overwrite an existing project file.");
    currentProject.save(destination);
    return { sourcePath: sourcePath, savedPath: destination.fsName, overwritten: false };
  }

  function setLayerProperty(args) {
    requireSavedProject();
    var comp = findComposition(args.compositionName);
    var layer = findLayer(comp, args.layerIndex);
    var path = args.propertyPath instanceof Array ? args.propertyPath : String(args.propertyPath).split("/");
    var key = path[path.length - 1];
    var aliases = { enabled: "enabled", threeD: "threeDLayer", motionBlur: "motionBlur", blendMode: "blendingMode" };
    if (path.length === 1 && aliases[key]) {
      if (key !== "blendMode" && typeof args.value !== "boolean") throw new Error(key + " must be a boolean.");
      return withUndoGroup("After Effects MCP: Set Layer Property", function () {
        if (key === "blendMode") {
          var modes = { normal: BlendingMode.NORMAL, multiply: BlendingMode.MULTIPLY, screen: BlendingMode.SCREEN, overlay: BlendingMode.OVERLAY, add: BlendingMode.ADD, colorDodge: BlendingMode.COLOR_DODGE, softLight: BlendingMode.SOFT_LIGHT };
          if (!modes.hasOwnProperty(args.value)) throw new Error("Unsupported blend mode.");
          layer.blendingMode = modes[args.value];
        } else layer[aliases[key]] = args.value;
        return { compositionName: comp.name, layerIndex: layer.index, layerName: layer.name, propertyPath: args.propertyPath, value: args.value };
      });
    }
    if (path.length === 1 && key === "parent") {
      if (typeof args.value !== "number" || args.value % 1 !== 0 || args.value < 0) throw new Error("parent must be 0 (no parent) or a one-based layer index.");
      var parent = args.value === 0 ? null : findLayer(comp, args.value);
      if (parent === layer) throw new Error("A layer cannot parent itself.");
      return withUndoGroup("After Effects MCP: Set Layer Parent", function () {
        layer.parent = parent;
        return { compositionName: comp.name, layerIndex: layer.index, layerName: layer.name, propertyPath: "parent", parentLayerIndex: parent ? parent.index : null };
      });
    }
    var property = resolvePropertyPath(layer, path);
    if (!(property instanceof Property)) throw new Error("Property path does not end at a settable property.");
    var propertyValue = args.value;
    var fillAlphaProperty = null;
    if (property.matchName === "ADBE Vector Fill Color" && propertyValue instanceof Array && (propertyValue.length === 3 || propertyValue.length === 4)) {
      var hasExplicitFillAlpha = propertyValue.length === 4;
      propertyValue = rgbColor(propertyValue);
      if (hasExplicitFillAlpha) {
        var fillGroup = property.parentProperty;
        fillAlphaProperty = fillGroup && fillGroup.property("ADBE Vector Fill Opacity");
        if (fillAlphaProperty) validatePropertyValue(fillAlphaProperty, colorAlpha(args.value) * 100, "fill alpha");
      }
    }
    validatePropertyValue(property, propertyValue, "layer property");
    return withUndoGroup("After Effects MCP: Set Layer Property", function () {
      if (typeof args.time === "number") {
        property.setValueAtTime(args.time, propertyValue);
        if (fillAlphaProperty) fillAlphaProperty.setValueAtTime(args.time, colorAlpha(args.value) * 100);
      } else {
        property.setValue(propertyValue);
        if (fillAlphaProperty) fillAlphaProperty.setValue(colorAlpha(args.value) * 100);
      }
      return { compositionName: comp.name, layerIndex: currentLayerIndex(comp, layer), layerName: layer.name, propertyName: property.name, value: args.value, time: args.time === undefined ? null : args.time };
    });
  }

  function ensureFolder(folder) {
    if (folder.exists) return true;
    if (!folder.parent || folder.parent.fsName === folder.fsName) return false;
    if (!ensureFolder(folder.parent)) return false;
    return folder.create();
  }

  function projectScopedFolder(path) {
    var currentProject = requireSavedProject();
    var base = currentProject.file.parent.fsName.replace(/\\/g, "/");
    var folder = new Folder(path);
    var target = folder.fsName.replace(/\\/g, "/");
    if (target !== base && target.indexOf(base + "/") !== 0) throw new Error("Output must remain inside the project folder.");
    if (!ensureFolder(folder)) throw new Error("Could not create the requested project output folder.");
    return folder;
  }

  function pngUInt32(data, offset) {
    return (data.charCodeAt(offset) & 255) * 16777216 +
      (data.charCodeAt(offset + 1) & 255) * 65536 +
      (data.charCodeAt(offset + 2) & 255) * 256 +
      (data.charCodeAt(offset + 3) & 255);
  }

  function inspectPngFile(path, expectedWidth, expectedHeight) {
    // Create a new File handle for every observation. ExtendScript can retain
    // stale metadata on the File object passed to saveFrameToPng().
    var file = new File(path);
    if (!file.exists) return { ready: false, exists: false, sizeBytes: 0, reason: "file is not visible yet" };
    var sizeBytes = file.length;
    if (sizeBytes < 45) return { ready: false, exists: true, sizeBytes: sizeBytes, reason: "file is empty or too small to be a complete PNG" };
    var header = "";
    var trailer = "";
    file.encoding = "BINARY";
    if (!file.open("r")) return { ready: false, exists: true, sizeBytes: sizeBytes, reason: "file could not be opened for verification: " + file.error };
    try {
      header = file.read(24);
      if (!file.seek(sizeBytes - 12, 0)) throw new Error("Could not seek to the PNG trailer.");
      trailer = file.read(12);
    } catch (readError) {
      return { ready: false, exists: true, sizeBytes: sizeBytes, reason: "PNG verification read failed: " + readError.toString() };
    } finally {
      file.close();
    }

    var signature = String.fromCharCode(137, 80, 78, 71, 13, 10, 26, 10);
    if (header.length !== 24 || header.substring(0, 8) !== signature) {
      return { ready: false, exists: true, sizeBytes: sizeBytes, reason: "PNG signature or header is incomplete" };
    }
    if (pngUInt32(header, 8) !== 13 || header.substring(12, 16) !== "IHDR") {
      return { ready: false, exists: true, sizeBytes: sizeBytes, reason: "PNG IHDR chunk is invalid" };
    }
    var width = pngUInt32(header, 16);
    var height = pngUInt32(header, 20);
    if (width !== expectedWidth || height !== expectedHeight) {
      return { ready: false, exists: true, sizeBytes: sizeBytes, reason: "PNG dimensions are " + width + "x" + height + "; expected " + expectedWidth + "x" + expectedHeight };
    }
    if (trailer.length !== 12 || pngUInt32(trailer, 0) !== 0 || trailer.substring(4, 8) !== "IEND" ||
        (trailer.charCodeAt(8) & 255) !== 174 || (trailer.charCodeAt(9) & 255) !== 66 ||
        (trailer.charCodeAt(10) & 255) !== 96 || (trailer.charCodeAt(11) & 255) !== 130) {
      return { ready: false, exists: true, sizeBytes: sizeBytes, reason: "PNG end chunk is missing or incomplete" };
    }
    return { ready: true, exists: true, sizeBytes: sizeBytes, width: width, height: height };
  }

  function waitForCompletePng(path, expectedWidth, expectedHeight, timeoutMs) {
    var startedAt = new Date().getTime();
    var previousSize = -1;
    var stableReads = 0;
    var lastState = { ready: false, exists: false, sizeBytes: 0, reason: "file is not visible yet" };
    while (new Date().getTime() - startedAt <= timeoutMs) {
      var state = inspectPngFile(path, expectedWidth, expectedHeight);
      lastState = state;
      if (state.reason && state.reason.indexOf("PNG dimensions are ") === 0) {
        throw new Error("Render resolution mismatch: " + state.reason + ". Check the composition or export resolution before retrying.");
      }
      if (state.ready && state.sizeBytes === previousSize) {
        stableReads++;
        if (stableReads >= 2) return state;
      } else {
        stableReads = 0;
      }
      previousSize = state.exists ? state.sizeBytes : -1;
      $.sleep(100);
    }
    throw new Error("Timed out after " + timeoutMs + " ms verifying PNG: " + lastState.reason + ".");
  }

  function compResolutionLabel(comp) {
    var factor = null;
    try { factor = comp.resolutionFactor; } catch (ignoredResolution) {}
    if (!(factor instanceof Array) || factor.length < 2) return "unknown resolution";
    if (factor[0] === 1 && factor[1] === 1) return "Full resolution";
    if (factor[0] === 2 && factor[1] === 2) return "Half resolution";
    if (factor[0] === 3 && factor[1] === 3) return "Third resolution";
    if (factor[0] === 4 && factor[1] === 4) return "Quarter resolution";
    return "reduced resolution (factor " + factor[0] + "x" + factor[1] + ")";
  }

  function requireFullRenderResolution(comp) {
    var factor = null;
    try { factor = comp.resolutionFactor; } catch (ignoredResolution) {}
    if (factor instanceof Array && factor.length >= 2 && (factor[0] !== 1 || factor[1] !== 1)) {
      throw new Error("Render rejected before writing files: composition '" + comp.name + "' is set to " + compResolutionLabel(comp) + ". Set the composition resolution to Full and retry.");
    }
  }

  function renderFrames(args) {
    var comp = findComposition(args.compositionName);
    if (args.startTime < 0 || args.endTime < args.startTime || args.endTime > comp.duration) throw new Error("Frame time range is outside the composition.");
    requireFullRenderResolution(comp);
    var folder = projectScopedFolder(args.outputFolder);
    var step = comp.frameDuration * args.everyNthFrame;
    var count = Math.floor((args.endTime - args.startTime) / step + 0.00001) + 1;
    if (count < 1 || count > 120) throw new Error("Frame render is limited to 120 images per call.");
    var pattern = args.filenamePattern;
    // Avoid regex literals here: some ExtendScript builds misparse slash/backslash
    // character classes while loading ScriptUI panels at startup.
    var patternValid = pattern.length > 0;
    for (var patternIndex = 0; patternIndex < pattern.length; patternIndex++) {
      var patternChar = pattern.charAt(patternIndex);
      var isLetterOrDigit = (patternChar >= "A" && patternChar <= "Z") ||
        (patternChar >= "a" && patternChar <= "z") ||
        (patternChar >= "0" && patternChar <= "9");
      if (!(isLetterOrDigit || patternChar === "." || patternChar === "_" ||
          patternChar === "{" || patternChar === "}" || patternChar === "-")) {
        patternValid = false;
        break;
      }
    }
    if (!patternValid) throw new Error("filenamePattern must be a filename only; use {frame} for the frame number.");
    if (count > 1 && pattern.indexOf("{frame}") < 0) throw new Error("filenamePattern must include {frame} when rendering multiple frames.");
    var files = [];
    for (var i = 0; i < count; i++) {
      var time = args.startTime + step * i;
      var frame = Math.round(time * comp.frameRate);
      var padded = ("000000" + frame).slice(-6);
      var filename = pattern.replace(/\{frame\}/g, padded);
      if (!/\.png$/i.test(filename)) filename += ".png";
      var file = new File(folder.fsName + "/" + filename);
      if (new File(file.fsName).exists) throw new Error("Refusing to overwrite existing frame: " + file.fsName);
      for (var prior = 0; prior < files.length; prior++) if (files[prior].file.fsName === file.fsName) throw new Error("filenamePattern produced duplicate frame names.");
      files.push({ file: file, time: time, frame: frame });
    }
    var completedFiles = [];
    var missingFrames = [];
    var warnings = [];
    for (var renderIndex = 0; renderIndex < files.length; renderIndex++) {
      var frameData = files[renderIndex];
      var file = frameData.file;
      var saveError = null;
      try {
        comp.saveFrameToPng(frameData.time, file);
      } catch (renderError) {
        saveError = renderError.toString();
      }
      try {
        var verified = waitForCompletePng(file.fsName, comp.width, comp.height, 8000);
        completedFiles.push({
          frame: frameData.frame,
          time: frameData.time,
          path: file.fsName,
          sizeBytes: verified.sizeBytes,
          width: verified.width,
          height: verified.height,
          verified: true
        });
        if (saveError) warnings.push({ frame: frameData.frame, path: file.fsName, message: "saveFrameToPng reported an error, but a complete PNG was verified: " + saveError });
      } catch (verificationError) {
        if (verificationError.toString().indexOf("Render resolution mismatch:") >= 0) {
          var cleanupFailures = [];
          for (var cleanupIndex = 0; cleanupIndex < files.length; cleanupIndex++) {
            var rejectedFile = new File(files[cleanupIndex].file.fsName);
            if (rejectedFile.exists && !rejectedFile.remove()) cleanupFailures.push(rejectedFile.fsName);
          }
          var cleanupText = cleanupFailures.length ? " Could not remove rejected output(s): " + cleanupFailures.join(", ") + "." : " Files written by this request were removed.";
          throw new Error("Render resolution mismatch: composition '" + comp.name + "' is set to " + compResolutionLabel(comp) + "; " + verificationError.toString() + cleanupText);
        }
        missingFrames.push({
          frame: frameData.frame,
          time: frameData.time,
          path: file.fsName,
          error: saveError ? "saveFrameToPng: " + saveError + "; verification: " + verificationError.toString() : verificationError.toString()
        });
      }
    }
    return {
      compositionName: comp.name,
      width: comp.width,
      height: comp.height,
      complete: missingFrames.length === 0,
      expectedFrameCount: count,
      completedFrameCount: completedFiles.length,
      files: completedFiles,
      missingFrames: missingFrames,
      warnings: warnings,
      quality: "After Effects draft-quality saveFrameToPng; files verified by PNG signature, dimensions, IEND trailer, and stable byte size"
    };
  }

  function renderMovie(args) {
    var currentProject = requireSavedProject();
    var comp = findComposition(args.compositionName);
    var output = new File(args.outputPath);
    var base = currentProject.file.parent.fsName.replace(/\\/g, "/");
    var target = output.parent.fsName.replace(/\\/g, "/");
    if (target !== base && target.indexOf(base + "/") !== 0) throw new Error("Movie output must remain inside the project folder.");
    if (!ensureFolder(output.parent)) throw new Error("Could not create the movie output folder.");
    if (!/\.mp4$/i.test(output.name)) throw new Error("H.264 review movies must use an .mp4 filename.");
    if (output.exists) throw new Error("Refusing to overwrite an existing movie.");
    var queued = currentProject.renderQueue;
    for (var i = 1; i <= queued.numItems; i++) {
      if (queued.item(i).status === RQItemStatus.QUEUED) throw new Error("Render queue already contains queued work; refusing to render unrelated items.");
    }
    return withUndoGroup("After Effects MCP: Render H.264 Movie", function () {
      var item = null;
      try {
        item = queued.items.add(comp);
        item.applyTemplate("Best Settings");
        var module = item.outputModule(1);
        var requestedTemplate = args.quality === "high" ? "H.264 - Match Render Settings - 40 Mbps" : (args.quality === "low" ? "H.264 - Match Render Settings - 5 Mbps" : "H.264 - Match Render Settings - 15 Mbps");
        var availableTemplates = module.templates;
        var normalizedRequested = requestedTemplate.replace(/\s+/g, " ").replace(/^\s+|\s+$/g, "");
        var template = null;
        for (var templateIndex = 0; templateIndex < availableTemplates.length; templateIndex++) {
          var candidateTemplate = String(availableTemplates[templateIndex]);
          if (candidateTemplate.replace(/\s+/g, " ").replace(/^\s+|\s+$/g, "") === normalizedRequested) {
            template = candidateTemplate;
            break;
          }
        }
        if (!template) throw new Error("After Effects does not have the expected H.264 output template '" + requestedTemplate + "'. Available H.264 templates: " + availableTemplates.join(", "));
        module.applyTemplate(template);
        var audioSettingApplied = module.setSettings({ "Output Audio": args.includeAudio === true ? "On" : "Off" });
        if (audioSettingApplied === false) throw new Error("After Effects did not accept the requested Output Audio setting.");
        module = item.outputModule(1);
        module.file = output;
        item.render = true;
        queued.render();
        if (!output.exists) throw new Error("After Effects completed without creating the requested movie.");
        return { compositionName: comp.name, outputPath: output.fsName, sizeBytes: output.length, codec: "H.264", quality: args.quality || "medium", includeAudio: args.includeAudio === true, outputTemplate: template };
      } catch (renderError) {
        var cleanupErrors = [];
        try { if (output.exists && !output.remove()) cleanupErrors.push("could not remove partial output " + output.fsName); } catch (outputCleanupError) { cleanupErrors.push("could not remove partial output " + output.fsName + ": " + outputCleanupError.toString()); }
        try { if (item) item.remove(); } catch (queueCleanupError) { cleanupErrors.push("could not remove temporary Render Queue item: " + queueCleanupError.toString()); }
        if (cleanupErrors.length) throw new Error(renderError.toString() + ". Cleanup warning: " + cleanupErrors.join("; "));
        throw renderError;
      }
    });
  }

  function runAllowedScript(args, expiresAt) {
    var currentProject = requireSavedProject();
    if (typeof expiresAt !== "number" || !isFinite(expiresAt)) throw new Error("The MCP server did not provide a script execution deadline; restart the MCP server before trying again.");
    if (new Date().getTime() >= expiresAt) throw new Error("Script execution was canceled because the MCP request had already expired. No script was run.");
    if (!args.scriptName || typeof args.scriptName !== "string" || args.scriptName.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9._ -]*\.jsx$/i.test(args.scriptName)) {
      throw new Error("The server did not provide a vetted .jsx filename.");
    }
    if (typeof args.scriptSource !== "string" || args.scriptSource.length === 0 || args.scriptSource.length > 102400) {
      throw new Error("The server did not provide valid script content within the 100 KB limit.");
    }
    if (typeof args.scriptHash !== "string" || !/^[0-9a-f]{64}$/i.test(args.scriptHash)) throw new Error("The server did not provide a valid SHA-256 script digest.");
    var projectPath = currentProject.file.fsName;
    return withUndoGroup("After Effects MCP: " + args.scriptName, function () {
      var tempFile = new File(Folder.temp.fsName + "/AfterEffectsMCP-run-" + new Date().getTime() + "-" + Math.floor(Math.random() * 1000000) + ".jsx");
      tempFile.encoding = "UTF-8";
      if (!tempFile.open("w")) throw new Error("Could not stage the allowlisted script for After Effects.");
      try { tempFile.write(args.scriptSource); } finally { tempFile.close(); }
      try {
        if (typeof expiresAt === "number" && new Date().getTime() >= expiresAt) throw new Error("Script execution was canceled because the MCP request expired before evaluation. No script was run.");
        $.evalFile(tempFile);
      } catch (scriptError) {
        throw new Error("Approved script '" + args.scriptName + "' failed: " + scriptError.toString() + ". After Effects wrapped the run in an Undo group, but scripts can create their own groups; file or other external side effects may remain.");
      } finally {
        try { tempFile.remove(); } catch (removeError) {}
      }
      return { scriptName: args.scriptName, scriptHash: args.scriptHash, projectPath: projectPath, completed: true, undoGroupWrapped: true, singleStepUndoGuaranteed: false, externalSideEffectsUndoable: false };
    });
  }

  function validatePropertyValue(property, value, label) {
    if (!property) {
      throw new Error("After Effects could not find the " + label + " property.");
    }
    var currentValue = property.value;
    if (typeof currentValue === "boolean") {
      if (typeof value !== "boolean") throw new Error(label + " must be true or false.");
      return;
    }
    if ((currentValue instanceof Array) !== (value instanceof Array)) {
      throw new Error(label + " requires " + (currentValue instanceof Array ? "an array" : "a single numeric value") + ".");
    }
    if (value instanceof Array && currentValue instanceof Array && value.length !== currentValue.length) {
      throw new Error(label + " requires " + currentValue.length + " values for this layer.");
    }
    if (value instanceof Array) {
      for (var valueIndex = 0; valueIndex < value.length; valueIndex++) {
        if (typeof value[valueIndex] !== "number" || !isFinite(value[valueIndex])) {
          throw new Error(label + " values must all be finite numbers.");
        }
      }
    } else if (typeof value !== "number" || !isFinite(value)) {
      throw new Error(label + " must be a finite number.");
    }
  }

  function normalizeLayerPosition(layer, property, value, label) {
    if (!(value instanceof Array)) throw new Error(label + " must be an array.");
    var currentValue = property ? property.value : null;
    var currentDimensions = currentValue instanceof Array ? currentValue.length : 0;
    if (layer && layer.threeDLayer) {
      if (value.length !== 3) throw new Error(label + " requires 3 values for 3D layer '" + layer.name + "'.");
      return value;
    }
    if (value.length !== 2) throw new Error(label + " requires 2 values for 2D layer '" + (layer ? layer.name : "") + "'.");
    // Some AE 2027 renderers expose a three-component ADBE Position value
    // even for a 2D layer. Preserve its current Z while accepting the normal
    // two-component 2D position supplied by clients.
    if (currentDimensions === 3) return [value[0], value[1], currentValue[2]];
    if (currentDimensions === 2) return value;
    throw new Error(label + " has an unsupported position dimensionality.");
  }

  function setLayerTransform(args) {
    var isSaved = !!project().file;
    var comp = findComposition(args.compositionName);
    var layer = findLayer(comp, args.layerIndex);
    return withUndoGroup("After Effects MCP: Set Layer Transform", function () {
      var transform = layer.property("ADBE Transform Group");
      var changed = [];
      var updates = [];
      if (args.anchorPoint) {
        updates.push({ property: transform.property("ADBE Anchor Point"), value: args.anchorPoint, label: "anchor point", name: "anchorPoint" });
        changed.push("anchorPoint");
      }
      if (args.position) {
        var positionProperty = transform.property("ADBE Position");
        var normalizedPosition = normalizeLayerPosition(layer, positionProperty, args.position, "position");
        updates.push({ property: positionProperty, value: normalizedPosition, label: "position", name: "position" });
        changed.push("position");
      }
      if (args.scale) {
        updates.push({ property: transform.property("ADBE Scale"), value: args.scale, label: "scale", name: "scale" });
        changed.push("scale");
      }
      if (typeof args.rotation === "number") {
        updates.push({ property: transform.property("ADBE Rotate Z"), value: args.rotation, label: "rotation", name: "rotation" });
        changed.push("rotation");
      }
      if (typeof args.opacity === "number") {
        updates.push({ property: transform.property("ADBE Opacity"), value: args.opacity, label: "opacity", name: "opacity" });
        changed.push("opacity");
      }
      for (var validationIndex = 0; validationIndex < updates.length; validationIndex++) {
        validatePropertyValue(updates[validationIndex].property, updates[validationIndex].value, updates[validationIndex].label);
      }
      for (var updateIndex = 0; updateIndex < updates.length; updateIndex++) {
        updates[updateIndex].property.setValue(updates[updateIndex].value);
      }
      return {
        compositionName: comp.name,
        layerIndex: layer.index,
        layerName: layer.name,
        changed: changed,
        projectSaved: isSaved,
        sessionOnly: !isSaved
      };
    });
  }

  function transformProperty(layer, propertyName) {
    var transform = layer.property("ADBE Transform Group");
    var matchNames = {
      anchorPoint: "ADBE Anchor Point",
      position: "ADBE Position",
      scale: "ADBE Scale",
      rotation: "ADBE Rotate Z",
      opacity: "ADBE Opacity"
    };
    return transform.property(matchNames[propertyName]);
  }

  function addKeyframe(args) {
    requireSavedProject();
    var comp = findComposition(args.compositionName);
    var layer = findLayer(comp, args.layerIndex);
    if (typeof args.time !== "number" || !isFinite(args.time) || args.time < 0) {
      throw new Error("Keyframe time must be a finite, non-negative number.");
    }
    if (args.time > comp.duration) {
      throw new Error("Keyframe time exceeds the composition duration of " + comp.duration + " seconds.");
    }
    var property = transformProperty(layer, args.property);
    if (!property) {
      throw new Error("After Effects could not find the " + args.property + " property.");
    }
    var currentValue = property.value;
    var expectsScalar = args.property === "rotation" || args.property === "opacity";
    if ((currentValue instanceof Array) === expectsScalar) {
      throw new Error(args.property + " does not match the value type of the After Effects property.");
    }
    if (args.value instanceof Array && currentValue instanceof Array && args.value.length !== currentValue.length) {
      throw new Error(args.property + " requires " + currentValue.length + " values for this layer.");
    }
    if ((args.value instanceof Array) !== !expectsScalar) {
      throw new Error(args.property + " requires " + (expectsScalar ? "a single numeric value" : "an array value") + ".");
    }
    if (args.value instanceof Array) {
      for (var keyframeValueIndex = 0; keyframeValueIndex < args.value.length; keyframeValueIndex++) {
        if (typeof args.value[keyframeValueIndex] !== "number" || !isFinite(args.value[keyframeValueIndex])) {
          throw new Error("Keyframe values must all be finite numbers.");
        }
      }
    } else if (typeof args.value !== "number" || !isFinite(args.value)) {
      throw new Error("Keyframe value must be a finite number.");
    }
    return withUndoGroup("After Effects MCP: Add Transform Keyframe", function () {
      property.setValueAtTime(args.time, args.value);
      return {
        compositionName: comp.name,
        layerIndex: layer.index,
        layerName: layer.name,
        property: args.property,
        time: args.time,
        keyframeCount: property.numKeys
      };
    });
  }

  function registrationId(config) {
    return config.instanceId || ("legacy-" + config.token);
  }

  function expireWriteLease() {
    if (activeWriteLease && activeWriteLease.expiresAt <= new Date().getTime()) {
      activeWriteLease = null;
    }
  }

  function run(command, config) {
    expireWriteLease();
    if (command.name === "acquire_write_lease") {
      if (activeWriteLease) {
        throw new Error("BUSY: another After Effects MCP registration holds the write lease.");
      }
      var requestedTtl = command.args && typeof command.args.ttlMs === "number" ? command.args.ttlMs : WRITE_LEASE_TTL_MS;
      requestedTtl = Math.max(WRITE_LEASE_TTL_MS, Math.min(3600000, requestedTtl));
      activeWriteLease = {
        owner: registrationId(config),
        leaseId: command.id,
        expiresAt: new Date().getTime() + requestedTtl
      };
      return { leaseId: activeWriteLease.leaseId, expiresAt: activeWriteLease.expiresAt };
    }
    if (command.name === "release_write_lease") {
      var released = false;
      if (
        activeWriteLease &&
        activeWriteLease.owner === registrationId(config) &&
        activeWriteLease.leaseId === command.leaseId
      ) {
        activeWriteLease = null;
        released = true;
      }
      return { released: released };
    }
    if (isWriteCommand(command.name)) {
      if (
        !activeWriteLease ||
        activeWriteLease.owner !== registrationId(config) ||
        activeWriteLease.leaseId !== command.leaseId
      ) {
        throw new Error("This After Effects write does not hold the current write lease.");
      }
    }
    if (command.name === "get_project_summary") {
      return summarizeProject();
    }
    if (command.name === "list_compositions") {
      return listCompositions();
    }
    if (command.name === "list_layers") {
      return listLayers(command.args || {});
    }
    if (command.name === "list_layer_property_tree") return listLayerPropertyTree(command.args || {});
    if (command.name === "list_effects") return listEffects(command.args || {});
    if (command.name === "list_available_effects") return listAvailableEffects(command.args || {});
    if (command.name === "create_composition") {
      return createComposition(command.args || {});
    }
    if (command.name === "set_composition_resolution") return setCompositionResolution(command.args || {});
    if (command.name === "add_text_layer") {
      return addTextLayer(command.args || {});
    }
    if (command.name === "add_solid_layer") return addSolidLayer(command.args || {});
    if (command.name === "add_shape_layer") return addShapeLayer(command.args || {});
    if (command.name === "add_camera") return addCamera(command.args || {});
    if (command.name === "duplicate_composition") return duplicateComposition(command.args || {});
    if (command.name === "duplicate_layer") return duplicateLayer(command.args || {});
    if (command.name === "save_project_as") return saveProjectAs(command.args || {});
    if (command.name === "set_layer_transform") {
      return setLayerTransform(command.args || {});
    }
    if (command.name === "add_keyframe") {
      return addKeyframe(command.args || {});
    }
    if (command.name === "set_expression") return setExpression(command.args || {});
    if (command.name === "remove_expression") return removeExpression(command.args || {});
    if (command.name === "edit_layers") return editLayers(command.args || {});
    if (command.name === "run_script") return runScript(command.args || {});
    if (command.name === "run_allowed_script") return runAllowedScript(command.args || {}, command.expiresAt);
    if (command.name === "apply_effect") return applyEffect(command.args || {});
    if (command.name === "set_effect_parameter") return setEffectParameter(command.args || {});
    if (command.name === "remove_layer") return removeLayer(command.args || {});
    if (command.name === "remove_layers") return removeLayers(command.args || {});
    if (command.name === "remove_effect") return removeEffect(command.args || {});
    if (command.name === "set_effect_enabled") return setEffectEnabled(command.args || {});
    if (command.name === "set_layer_property") return setLayerProperty(command.args || {});
    if (command.name === "render_frames") return renderFrames(command.args || {});
    if (command.name === "render_movie") return renderMovie(command.args || {});
    if (command.name === "save_project_version") return saveProjectVersion();
    throw new Error("This companion does not allow the command '" + command.name + "'.");
  }

  function postCommandResult(config, command, response) {
    var posted = request(config, "POST", "/v1/commands/" + command.id + "/result", response);
    if (posted.status !== 200) {
      throw new Error("Could not return the command result (HTTP " + posted.status + ").");
    }
  }

  function isWriteCommand(commandName) {
    return commandName === "create_composition" ||
      commandName === "set_composition_resolution" ||
      commandName === "add_text_layer" ||
      commandName === "add_solid_layer" ||
      commandName === "add_shape_layer" ||
      commandName === "add_camera" ||
      commandName === "duplicate_composition" ||
      commandName === "duplicate_layer" ||
      commandName === "save_project_as" ||
      commandName === "set_layer_transform" ||
      commandName === "add_keyframe" ||
      commandName === "set_expression" ||
      commandName === "remove_expression" ||
      commandName === "edit_layers" ||
      commandName === "run_script" ||
      commandName === "run_allowed_script" ||
      commandName === "apply_effect" ||
      commandName === "set_effect_parameter" ||
      commandName === "remove_layer" ||
      commandName === "remove_layers" ||
      commandName === "remove_effect" ||
      commandName === "set_effect_enabled" ||
      commandName === "set_layer_property" ||
      commandName === "render_frames" ||
      commandName === "render_movie" ||
      commandName === "save_project_version";
  }

  function setStatus(message) {
    if (!statusText || disposed) {
      return;
    }
    try {
      statusText.text = message;
    } catch (error) {
      // A scheduled callback can race a panel close. Never keep a stale UI ref.
      statusText = null;
    }
  }

  function pollBridge(config) {
    var next = request(config, "GET", "/v1/commands/next", null);
    if (next.status === 204) {
      return null;
    }
    if (next.status !== 200) {
      throw new Error("Bridge returned HTTP " + next.status);
    }
    var response;
    try {
      response = { ok: true, result: run(next.body, config) };
    } catch (commandError) {
      response = { ok: false, error: commandError.toString() };
    }
    postCommandResult(config, next.body, response);
    return next.body.name;
  }

  function hasLeaseOwnerRegistration(owner, configs) {
    for (var i = 0; i < configs.length; i++) {
      if (registrationId(configs[i]) === owner) {
        return true;
      }
    }
    try {
      if (configFolder.exists) {
        var files = configFolder.getFiles("*.json");
        for (var fileIndex = 0; fileIndex < files.length; fileIndex++) {
          if (files[fileIndex].name === owner + ".json") {
            return true;
          }
        }
      }
      // A legacy registration has no stable filename owner key. Keep its lease
      // until expiry rather than clearing it during a transient read failure.
      if (owner.indexOf("legacy-") === 0 && legacyConfigFile.exists) {
        return true;
      }
    } catch (error) {
      return true;
    }
    return false;
  }

  function poll() {
    if (polling || disposed) {
      return;
    }
    polling = true;
    try {
      var configs = readConfigs();
      expireWriteLease();
      if (activeWriteLease) {
        if (!hasLeaseOwnerRegistration(activeWriteLease.owner, configs)) {
          activeWriteLease = null;
        }
      }
      if (configs.length === 0) {
        setStatus("Waiting for the MCP server to start…");
        return;
      }
      var connected = 0;
      var completed = [];
      var lastError = null;
      for (var i = 0; i < configs.length; i++) {
        try {
          var commandName = pollBridge(configs[i]);
          connected++;
          if (commandName) {
            completed.push(commandName);
          }
        } catch (bridgeError) {
          lastError = bridgeError;
        }
      }
      if (connected === 0) {
        throw lastError || new Error("No registered local bridge responded.");
      }
      var bridgeLabel = connected === 1 ? "bridge" : "bridges";
      if (completed.length > 0) {
        setStatus("Connected to " + connected + " " + bridgeLabel + " — completed " + completed.join(", ") + ".");
      } else {
        setStatus("Connected to " + connected + " " + bridgeLabel + " — waiting for commands.");
      }
    } catch (error) {
      setStatus("Waiting for bridge: " + error.toString());
    } finally {
      polling = false;
    }
  }

  if ($.global.afterEffectsMcpTaskId) {
    try {
      app.cancelTask($.global.afterEffectsMcpTaskId);
    } catch (cancelError) {
      // The task may already have completed or been cancelled during shutdown.
    }
    $.global.afterEffectsMcpTaskId = null;
  }
  $.global.afterEffectsMcpPoll = poll;

  var panel = thisObj instanceof Panel ? thisObj : new Window("palette", "After Effects MCP", undefined, { resizeable: true });
  panel.orientation = "column";
  panel.alignChildren = ["fill", "top"];
  panel.add("statictext", undefined, "Local companion v" + PANEL_VERSION);
  statusText = panel.add("statictext", undefined, "Waiting for the MCP server to start…", { multiline: true });
  var refreshButton = panel.add("button", undefined, "Check connection now");
  refreshButton.onClick = poll;
  panel.layout.layout(true);
  panel.onResizing = panel.onResize = function () { this.layout.resize(); };
  panel.onClose = function () {
    disposed = true;
    statusText = null;
    if (scheduledTaskId) {
      try {
        app.cancelTask(scheduledTaskId);
      } catch (cancelError) {
        // Ignore shutdown races.
      }
      if ($.global.afterEffectsMcpTaskId === scheduledTaskId) {
        $.global.afterEffectsMcpTaskId = null;
      }
      scheduledTaskId = null;
    }
  };

  scheduledTaskId = app.scheduleTask("$.global.afterEffectsMcpPoll()", POLL_INTERVAL_MS, true);
  $.global.afterEffectsMcpTaskId = scheduledTaskId;
  poll();
  if (panel instanceof Window) {
    panel.center();
    panel.show();
  }
})(this);
