// Escrito por KDS
(function () {
  var PLUGIN_ID = "com.user.java.termux.lsp";
  var SERVER_ID = "jdtls-termux";
  var RUNTIME_ID = "termux-ws";
  var DEFAULT_WS_URL = "ws://127.0.0.1:2087/";
  var URL_KEY = "java-termux-lsp:ws-url";          // localStorage.setItem(URL_KEY, "ws://127.0.0.1:PUERTO/")
  var AUTO_KEY = "java-termux-lsp:auto-template";  // localStorage.setItem(AUTO_KEY, "0") desactiva el selector
  var TERMUX_HOME = "/data/data/com.termux/files/home";
  var warned = false;

  // ---------------------------------------------------------------- utilidades
  function log(msg) { console.log("[java-termux-lsp] " + msg); }

  function say(msg) {
    log(msg);
    try { window.toast(msg, 3000); } catch (e) {}
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function getWsUrl() {
    try {
      var custom = localStorage.getItem(URL_KEY);
      if (custom && /^wss?:\/\//.test(custom)) return custom;
    } catch (e) {}
    return DEFAULT_WS_URL;
  }

  function runUrl() { return getWsUrl().replace(/\/+$/, "") + "/run"; }

  function autoEnabled() {
    try { return localStorage.getItem(AUTO_KEY) !== "0"; } catch (e) { return true; }
  }

  // Decodifica %XX repetidamente (las URIs content:// vienen doblemente codificadas).
  function decode(s) {
    var out = s;
    for (var i = 0; i < 3; i++) {
      try {
        var d = decodeURIComponent(out);
        if (d === out) break;
        out = d;
      } catch (e) { break; }
    }
    return out;
  }

  // content://com.termux.documents/tree/...::/data/data/com.termux/files/home/x -> /data/data/.../home/x
  function toTermuxPath(uri) {
    if (typeof uri !== "string" || !uri) return null;
    var s = decode(uri);
    var i = s.lastIndexOf(TERMUX_HOME);
    if (i < 0) return null;
    return s.slice(i).replace(/\/{2,}/g, "/").replace(/(.)\/+$/, "$1");
  }

  function toTermuxUri(uri) {
    var p = toTermuxPath(uri);
    if (!p) return null;
    // Por segmento: encodeURI deja pasar '#' y '?', que rompen la URI.
    return "file://" + p.split("/").map(encodeURIComponent).join("/");
  }

  // ---------------------------------------------------------------- LSP
  function probe(url, timeout) {
    return new Promise(function (resolve) {
      var ws, done = false, timer;
      function finish(ok) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { if (ws) ws.close(); } catch (e) {}
        resolve(ok);
      }
      try { ws = new WebSocket(url); } catch (e) { return resolve(false); }
      timer = setTimeout(function () { finish(false); }, timeout);
      ws.onopen = function () { finish(true); };
      ws.onerror = function () { finish(false); };
    });
  }

  function makeRuntime() {
    return {
      id: RUNTIME_ID,
      label: "Termux (jdtls)",
      priority: 500,
      canHandle: function (server) {
        return !!server && server.id === SERVER_ID;
      },
      resolveUris: function (server, context) {
        var doc = toTermuxUri(context.originalDocumentUri) ||
          toTermuxUri(context.documentUri) || null;
        var root = toTermuxUri(context.originalRootUri) ||
          toTermuxUri(context.rootUri) || null;
        log("doc=" + doc + " root=" + root);
        if (!doc && !warned) {
          warned = true;
          say("Java LSP: abre el archivo desde una carpeta de Termux");
        }
        return {
          documentUri: doc || context.normalizedDocumentUri || null,
          rootUri: root || context.normalizedRootUri || null,
          scope: "workspace"
        };
      },
      checkInstallation: async function () {
        return { status: "present", version: "external", canInstall: false, canUpdate: false };
      },
      start: async function () {
        var url = getWsUrl();
        log("conectando a " + url);
        var ok = false;
        for (var i = 0; i < 4 && !ok; i++) {
          ok = await probe(url, 1500);
          if (!ok) await sleep(1000);
        }
        if (!ok) say("Java LSP: no hay puente en " + url + ". Ejecuta termux/start.sh en Termux");
        return { kind: "websocket", providerId: RUNTIME_ID, url: url };
      }
    };
  }

  function unregisterAll(lsp) {
    try { lsp.servers.unregister(SERVER_ID); } catch (e) {}
    try { lsp.runtimes.unregister(RUNTIME_ID); } catch (e) {}
  }

  // ---------------------------------------------------------------- editor
  function em() { return window.editorManager; }
  function active() { return em() && em().activeFile; }
  function isJava(f) { return !!f && typeof f.name === "string" && /\.java$/i.test(f.name); }
  function isIdent(s) { return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s); }

  function getText() {
    var e = em() && em().editor;
    if (!e) return null;
    try { if (typeof e.getValue === "function") return e.getValue(); } catch (_) {}
    try { if (e.state && e.state.doc) return e.state.doc.toString(); } catch (_) {}
    return null;
  }

  // Funciona con CodeMirror 6 y con Ace.
  function setText(text, cursor) {
    var e = em() && em().editor;
    if (!e) return false;
    try {
      if (e.state && typeof e.dispatch === "function") {
        e.dispatch({
          changes: { from: 0, to: e.state.doc.length, insert: text },
          selection: { anchor: cursor }
        });
      } else if (e.session && typeof e.session.setValue === "function") {
        e.session.setValue(text);
        e.moveCursorToPosition(e.session.doc.indexToPosition(cursor, 0));
      } else if (typeof e.setValue === "function") {
        e.setValue(text, 1);
      } else {
        return false;
      }
      try { e.focus(); } catch (_) {}
      return true;
    } catch (err) {
      log("setText: " + err);
      return false;
    }
  }

  // ---------------------------------------------------------------- plantillas
  var CURSOR = "\u0001";
  var KINDS = [
    ["class", "Clase"],
    ["main", "Clase con main"],
    ["interface", "Interfaz"],
    ["enum", "Enum"],
    ["record", "Record"],
    ["empty", "Vacío"]
  ];

  function render(kind, name, pkg) {
    var head = pkg ? "package " + pkg + ";\n\n" : "";
    var body;
    switch (kind) {
      case "class":
        body = "public class " + name + " {\n    " + CURSOR + "\n}\n"; break;
      case "main":
        body = "public class " + name + " {\n\n    public static void main(String[] args) {\n        " +
          CURSOR + "\n    }\n}\n"; break;
      case "interface":
        body = "public interface " + name + " {\n    " + CURSOR + "\n}\n"; break;
      case "enum":
        body = "public enum " + name + " {\n    " + CURSOR + "\n}\n"; break;
      case "record":
        body = "public record " + name + "(" + CURSOR + ") {\n}\n"; break;
      default:
        return null;
    }
    var text = head + body;
    return { text: text.replace(CURSOR, ""), cursor: text.indexOf(CURSOR) };
  }

  // .../src/main/java/com/app/model/X.java -> com.app.model
  function derivePackage(filePath) {
    if (!filePath) return "";
    var dir = filePath.replace(/\/[^\/]*$/, "") + "/";
    var markers = ["/src/main/java/", "/src/test/java/", "/src/", "/java/"];
    for (var i = 0; i < markers.length; i++) {
      var at = dir.indexOf(markers[i]);
      if (at < 0) continue;
      var rest = dir.slice(at + markers[i].length).replace(/\/$/, "");
      if (!rest) return "";
      var segs = rest.split("/");
      return segs.every(isIdent) ? segs.join(".") : "";
    }
    return "";
  }

  async function pickTemplate() {
    try {
      var select = acode.require("select");
      return await select("Java: generar estructura", KINDS.map(function (k) { return [k[0], k[1]]; }));
    } catch (e) { return null; }
  }

  async function applyTemplate(manual) {
    var file = active();
    if (!isJava(file)) { if (manual) say("Abre un archivo .java"); return; }
    var text = getText();
    if (text === null) { if (manual) say("No se pudo leer el editor"); return; }
    if (text.trim() !== "") { if (manual) say("El archivo no está vacío"); return; }
    var name = file.name.replace(/\.java$/i, "");
    if (!isIdent(name)) { if (manual) say("'" + name + "' no es un nombre de clase válido"); return; }

    var kind = await pickTemplate();
    if (!kind || kind === "empty") return;

    // El usuario pudo cambiar de archivo o escribir mientras elegía.
    if (active() !== file) return;
    var again = getText();
    if (again === null || again.trim() !== "") return;

    var r = render(kind, name, derivePackage(toTermuxPath(file.uri)));
    if (r) setText(r.text, r.cursor);
  }

  var prompted = {};
  function maybeAutoPrompt() {
    if (!autoEnabled()) return;
    var f = active();
    if (!isJava(f) || prompted[f.id]) return;
    prompted[f.id] = true; // una sola vez por archivo
    var t = getText();
    if (t !== null && t.trim() === "") applyTemplate(false);
  }

  // ---------------------------------------------------------------- panel de salida
  var panel = null, outEl = null, inputEl = null, titleEl = null;
  var runBtn = null, runInHeader = false;
  var runWs = null, running = false;

  function mk(tagName, css, text) {
    var el = document.createElement(tagName);
    if (css) el.style.cssText = css;
    if (text) el.textContent = text;
    return el;
  }

  function panelButton(label, onclick) {
    var b = mk("button", "margin-left:6px;padding:4px 10px;background:#333;color:#ddd;border:1px solid #555;border-radius:4px;font:12px sans-serif;", label);
    b.onclick = onclick;
    return b;
  }

  function ensurePanel() {
    if (panel) return;
    panel = mk("div", "position:fixed;left:0;right:0;bottom:0;height:45vh;z-index:9999;display:none;flex-direction:column;background:#1e1e1e;color:#ddd;border-top:1px solid #555;");
    var bar = mk("div", "display:flex;align-items:center;padding:6px 8px;background:#2a2a2a;font:13px sans-serif;");
    titleEl = mk("span", "flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;", "Salida");
    bar.appendChild(titleEl);
    bar.appendChild(panelButton("Limpiar", function () { outEl.textContent = ""; }));
    bar.appendChild(panelButton("Detener", function () { stopRun(); }));
    bar.appendChild(panelButton("Cerrar", function () { hidePanel(); }));
    outEl = mk("div", "flex:1;overflow:auto;padding:8px;font:12px/1.4 monospace;white-space:pre-wrap;word-break:break-word;user-select:text;-webkit-user-select:text;");
    inputEl = mk("input", "border:0;border-top:1px solid #444;padding:8px;background:#252526;color:#ddd;font:12px monospace;outline:none;");
    inputEl.placeholder = "Entrada del programa (Enter para enviar)";
    inputEl.addEventListener("keydown", function (ev) {
      if (ev.key !== "Enter") return;
      var v = inputEl.value;
      inputEl.value = "";
      appendOut(v + "\n", "info");
      sendRun({ type: "stdin", data: v + "\n" });
    });
    panel.appendChild(bar);
    panel.appendChild(outEl);
    panel.appendChild(inputEl);
    document.body.appendChild(panel);
  }

  function showPanel() { ensurePanel(); panel.style.display = "flex"; positionFab(); }
  function hidePanel() { if (panel) panel.style.display = "none"; positionFab(); }

  var COLORS = { stderr: "#ff6b6b", info: "#7aa2f7", stdout: "#ddd" };
  function appendOut(text, stream) {
    ensurePanel();
    var s = mk("span", "color:" + (COLORS[stream] || COLORS.stdout) + ";", text);
    outEl.appendChild(s);
    while (outEl.childNodes.length > 2000) outEl.removeChild(outEl.firstChild);
    outEl.scrollTop = outEl.scrollHeight;
  }

  function sendRun(obj) {
    try { if (runWs && runWs.readyState === 1) runWs.send(JSON.stringify(obj)); } catch (e) {}
  }

  // ---------------------------------------------------------------- boton ejecutar
  var visTimer = null, headerLosses = 0, lastTrigger = 0;
  var HANDSHAKE_MS = 4000;
  var BUTTON_KEY = "java-termux-lsp:button"; // "floating" fuerza el boton flotante

  // Acode puede entregar el toque por "action" (comando) y por onclick a la vez:
  // se ignora el segundo aviso para no lanzar y detener la ejecucion al mismo tiempo.
  function trigger() {
    var now = Date.now();
    if (now - lastTrigger < 700) return;
    lastTrigger = now;
    log("ejecutar (toque o comando)");
    runCurrent().catch(function (e) { say("Java: error al ejecutar (" + (e && e.message) + ")"); });
  }

  function wantFloating() {
    try { return localStorage.getItem(BUTTON_KEY) === "floating"; } catch (e) { return false; }
  }

  function positionFab() {
    if (!runBtn || runInHeader) return;
    var open = panel && panel.style.display !== "none";
    runBtn.style.bottom = open ? "calc(45vh + 12px)" : "140px";
  }

  function setRunning(on) {
    running = on;
    if (!runBtn) return;
    if (runInHeader) {
      // No cambiar la clase del icono: si la fuente no trae "stop" el boton se vuelve invisible.
      runBtn.style.color = on ? "#ff5252" : "";
    } else {
      runBtn.textContent = on ? "\u25A0" : "\u25B6";
      runBtn.style.background = on ? "#c62828" : "#2e7d32";
    }
    runBtn.title = on ? "Detener" : "Compilar y ejecutar";
  }

  function createButton(forceFab) {
    var host = em() && em().header;
    if (!forceFab && !wantFloating() && host && host.nodeType === 1) {
      runBtn = document.createElement("span");
      runBtn.className = "icon play_arrow";
      // Los iconos de la barra de Acode responden por "action" (ejecuta el comando java-run);
      // onclick queda de respaldo y trigger() evita el doble disparo.
      runBtn.setAttribute("action", "java-run");
      try { host.insertBefore(runBtn, host.lastElementChild); } catch (e) { host.appendChild(runBtn); }
      runInHeader = true;
    } else {
      runBtn = mk("button", "position:fixed;right:14px;bottom:140px;width:48px;height:48px;border-radius:50%;border:0;z-index:9998;display:none;align-items:center;justify-content:center;background:#2e7d32;color:#fff;font-size:20px;box-shadow:0 2px 8px rgba(0,0,0,.4);", "\u25B6");
      document.body.appendChild(runBtn);
      runInHeader = false;
    }
    runBtn.onclick = function () { trigger(); };
    setRunning(running);
    positionFab();
  }

  function removeButton() {
    if (runBtn && runBtn.parentNode) runBtn.parentNode.removeChild(runBtn);
    runBtn = null;
  }

  // Si Acode reconstruye la cabecera y retira el boton, lo vuelve a crear
  // (a la segunda vez pasa al boton flotante).
  function ensureButton() {
    if (runBtn && runBtn.parentNode && runBtn.isConnected !== false) return;
    if (runBtn) headerLosses++;
    runBtn = null;
    createButton(headerLosses >= 2);
  }

  // Si el boton de la cabecera no ocupa espacio (hueco no visible), pasa al flotante.
  function checkVisible() {
    if (!runBtn || !runInHeader || !isJava(active())) return;
    if (runBtn.offsetWidth === 0 && runBtn.offsetHeight === 0) {
      log("boton de cabecera no visible; uso boton flotante");
      removeButton();
      createButton(true);
      updateButton();
    }
  }

  function updateButton() {
    ensureButton();
    if (!runBtn) return;
    var show = isJava(active());
    runBtn.style.display = show ? (runInHeader ? "" : "flex") : "none";
    if (show && runInHeader) {
      clearTimeout(visTimer);
      visTimer = setTimeout(checkVisible, 400);
    }
  }

  function makeRunButton() { createButton(false); updateButton(); }

  function finishRun(ws) {
    if (runWs !== ws) return;
    runWs = null;
    setRunning(false);
    try { ws.close(); } catch (e) {}
  }

  function stopRun() {
    if (runWs && runWs.readyState === 1) { sendRun({ type: "stop" }); return; }
    if (runWs) finishRun(runWs);   // todavia conectando
    else setRunning(false);        // esperando el guardado
  }

  async function runCurrent() {
    if (running) { stopRun(); return; }
    var f = active();
    if (!isJava(f)) { say("Abre un archivo .java"); return; }
    var p = toTermuxPath(f.uri);
    if (!p) { say("Abre el archivo desde una carpeta de Termux"); return; }

    setRunning(true); // desde ya: un segundo toque detiene en vez de lanzar otra ejecucion
    showPanel();
    outEl.textContent = "";
    titleEl.textContent = "Ejecutando " + f.name;

    if (f.isUnsaved) {
      appendOut("Guardando " + f.name + "...\n", "info");
      try { acode.exec("save"); } catch (e) {}
      await sleep(600);
      if (!running) return; // cancelado mientras tanto
    }

    var url = runUrl();
    appendOut("Conectando con el puente (" + url + ")...\n", "info");
    var ws;
    try { ws = new WebSocket(url); } catch (e) {
      appendOut("No se pudo abrir " + url + "\n", "stderr");
      setRunning(false);
      return;
    }
    runWs = ws;
    var ready = false, exited = false;

    // El puente nuevo saluda con {type:"ready"} al conectar a /run. Si no llega,
    // en ese puerto corre otra version (p. ej. el puente anterior, que solo habla LSP).
    var timer = setTimeout(function () {
      if (ready || runWs !== ws) return;
      appendOut("El puente no respondió a /run.\nProbablemente sigue corriendo la versión anterior: ciérrala (Ctrl+C en Termux, o `pkill -f bridge`) y ejecuta `bash termux/start.sh`.\n", "stderr");
      finishRun(ws);
    }, HANDSHAKE_MS);

    ws.onmessage = function (ev) {
      var m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.type === "ready") {
        ready = true;
        clearTimeout(timer);
        appendOut("Conectado. Ejecutando...\n", "info");
        ws.send(JSON.stringify({ type: "run", path: p }));
        try { inputEl.focus(); } catch (e) {}
      } else if (m.type === "out") {
        appendOut(m.data, m.stream);
      } else if (m.type === "exit") {
        exited = true;
        appendOut("\n[Terminó con código " + m.code + "]\n", "info");
        titleEl.textContent = f.name + " - código " + m.code;
        finishRun(ws);
      }
    };
    ws.onerror = function () {
      if (!ready) appendOut("No se pudo conectar con el puente en " + url + ". ¿Está corriendo termux/start.sh?\n", "stderr");
    };
    ws.onclose = function () {
      clearTimeout(timer);
      if (ready && !exited && runWs === ws) appendOut("\n[Conexión cerrada]\n", "stderr");
      finishRun(ws);
    };
  }

  // ---------------------------------------------------------------- inicio / cierre
  var FILE_EVENTS = ["switch-file", "file-loaded", "new-file", "rename-file"];
  var fileTimer = null;
  function onFileChange() {
    updateButton();
    clearTimeout(fileTimer);
    fileTimer = setTimeout(maybeAutoPrompt, 500); // deja que el editor cargue el contenido
  }

  function initUi() {
    var m = em();
    if (!m) { log("editorManager no disponible"); return; }
    makeRunButton();
    FILE_EVENTS.forEach(function (ev) { try { m.on(ev, onFileChange); } catch (e) {} });
    try {
      var cmds = m.editor.commands;
      cmds.addCommand({
        name: "java-run", description: "Java: compilar y ejecutar",
        bindKey: { win: "Ctrl-F5", mac: "Ctrl-F5" }, exec: function () { trigger(); }
      });
      cmds.addCommand({
        name: "java-template", description: "Java: generar estructura",
        exec: function () { applyTemplate(true); }
      });
    } catch (e) { log("comandos no registrados: " + e); }
    onFileChange();
  }

  function destroyUi() {
    var m = em();
    if (m) {
      FILE_EVENTS.forEach(function (ev) { try { m.off(ev, onFileChange); } catch (e) {} });
      try {
        m.editor.commands.removeCommand("java-run");
        m.editor.commands.removeCommand("java-template");
      } catch (e) {}
    }
    clearTimeout(fileTimer);
    clearTimeout(visTimer);
    if (runWs) { try { runWs.close(); } catch (e) {} runWs = null; }
    if (runBtn && runBtn.parentNode) runBtn.parentNode.removeChild(runBtn);
    if (panel && panel.parentNode) panel.parentNode.removeChild(panel);
    runBtn = panel = outEl = inputEl = titleEl = null;
  }

  if (window.acode) {
    acode.setPluginInit(PLUGIN_ID, function () {
      var lsp = acode.require("lsp");
      if (!lsp) {
        say("Java LSP: modulo lsp no disponible");
      } else {
        try {
          unregisterAll(lsp);
          lsp.runtimes.register(makeRuntime());
          lsp.upsert(lsp.defineServer({
            id: SERVER_ID,
            label: "Java (Termux jdtls)",
            languages: ["java"],
            runtimes: [RUNTIME_ID],
            useWorkspaceFolders: true,
            transport: { kind: "stdio", command: "jdtls", args: [] },
            startupTimeout: 90000,
            enabled: true
          }));
        } catch (e) {
          say("Java LSP: error al registrar (" + (e && e.message) + ")");
        }
      }
      initUi();
    });
    acode.setPluginUnmount(PLUGIN_ID, function () {
      var lsp = acode.require("lsp");
      if (lsp) unregisterAll(lsp);
      destroyUi();
    });
  }
})();
