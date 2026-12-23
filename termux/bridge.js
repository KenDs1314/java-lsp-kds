#!/usr/bin/env node
// Escrito por KDS
// Puente para Acode <-> Termux.
//   ws://127.0.0.1:2087/      LSP: WebSocket <-> stdio de jdtls (anade/quita Content-Length)
//   ws://127.0.0.1:2087/run   Compilar y ejecutar .java (javac/java, mvn, gradle)
const { WebSocketServer } = require("ws");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const VERSION = "0.2.0-beta";
const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT || 2087);
const JDTLS_HOME = process.env.JDTLS_HOME || path.join(os.homedir(), "jdtls");
const DATA = process.env.JDTLS_DATA || path.join(os.homedir(), ".cache", "jdtls-ws");
const HOME = fs.realpathSync(os.homedir());

// ---------- seguridad ----------
function inHome(p) {
  const r = path.relative(HOME, p);
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
}
// Una pagina web abierta en el navegador del telefono no debe poder ejecutar codigo.
function originAllowed(origin) {
  if (!origin || origin === "null") return true;
  return /^(https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?|file:\/\/.*)$/.test(origin);
}

const wss = new WebSocketServer({
  host: HOST,
  port: PORT,
  verifyClient: (info) => {
    if ((info.req.url || "").startsWith("/run") && !originAllowed(info.origin)) {
      console.error("/run rechazado, origen: " + info.origin);
      return false;
    }
    return true;
  },
});

// ---------- LSP ----------
let currentLsp = null; // un solo jdtls a la vez

// jdtls necesita un -data propio por proyecto; se deduce de rootUri.
function dataDirFor(firstMessage) {
  let key = "default";
  try {
    const p = JSON.parse(firstMessage).params || {};
    const uri = p.rootUri || (p.workspaceFolders && p.workspaceFolders[0] && p.workspaceFolders[0].uri);
    if (uri) key = uri;
  } catch (e) {}
  return path.join(DATA, crypto.createHash("sha1").update(key).digest("hex").slice(0, 12));
}

// El script `jdtls` (Python) lanza Java como hijo: hay que matar todo el grupo,
// si no queda un Java huerfano que bloquea el workspace.
function killGroup(proc, sig) {
  try { process.kill(-proc.pid, sig); } catch (e) { try { proc.kill(sig); } catch (_) {} }
}

function stopCurrent() {
  const p = currentLsp;
  currentLsp = null;
  if (!p || p.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => { killGroup(p, "SIGKILL"); resolve(); }, 5000);
    p.once("exit", () => { clearTimeout(t); resolve(); });
    killGroup(p, "SIGTERM");
  });
}

// Lanza Java directamente con el launcher de ~/jdtls (sin el script Python `jdtls`,
// que en Termux suele fallar). JDTLS_CMD fuerza otro ejecutable; si no hay launcher, usa `jdtls`.
function jdtlsCommand(dataDir) {
  if (process.env.JDTLS_CMD) return { cmd: process.env.JDTLS_CMD, args: ["-data", dataDir] };
  let jar = null;
  try {
    const dir = path.join(JDTLS_HOME, "plugins");
    const jars = fs.readdirSync(dir).filter((f) => /^org\.eclipse\.equinox\.launcher_.*\.jar$/.test(f)).sort();
    if (jars.length) jar = path.join(dir, jars[jars.length - 1]);
  } catch (e) {}
  if (!jar) return { cmd: "jdtls", args: ["-data", dataDir] };
  let conf = path.join(JDTLS_HOME, "config_linux");
  const arm = path.join(JDTLS_HOME, "config_linux_arm");
  if (os.arch() === "arm64" && fs.existsSync(arm)) conf = arm;
  return {
    cmd: "java",
    args: [
      "-Declipse.application=org.eclipse.jdt.ls.core.id1",
      "-Dosgi.bundles.defaultStartLevel=4",
      "-Declipse.product=org.eclipse.jdt.ls.core.product",
      "-Xmx" + (process.env.JDTLS_XMX || "512m"),
      "--add-modules=ALL-SYSTEM",
      "--add-opens", "java.base/java.util=ALL-UNNAMED",
      "--add-opens", "java.base/java.lang=ALL-UNNAMED",
      "-jar", jar, "-configuration", conf, "-data", dataDir,
    ],
  };
}

function startJdtls(ws, dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const c = jdtlsCommand(dataDir);
  console.log("[lsp] " + c.cmd + " ... -configuration " + (c.args[c.args.indexOf("-configuration") + 1] || "(script)") + " -data " + dataDir);
  const proc = spawn(c.cmd, c.args, { detached: true, stdio: ["pipe", "pipe", "inherit"] });
  let buf = Buffer.alloc(0);
  proc.stdout.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      const m = /Content-Length:\s*(\d+)/i.exec(buf.subarray(0, end).toString("ascii"));
      if (!m) { buf = buf.subarray(end + 4); continue; }
      const len = Number(m[1]);
      if (buf.length < end + 4 + len) return;
      const body = buf.subarray(end + 4, end + 4 + len).toString("utf8");
      buf = buf.subarray(end + 4 + len);
      if (ws.readyState === ws.OPEN) ws.send(body);
    }
  });
  proc.stdin.on("error", () => {});
  proc.on("error", (e) => { console.error("[lsp] no se pudo lanzar " + c.cmd + ": " + e.message); ws.close(); });
  proc.on("exit", (code) => {
    console.log("[lsp] jdtls termino (codigo " + code + ")");
    if (ws.readyState === ws.OPEN) ws.close();
  });
  return proc;
}

function handleLsp(ws) {
  console.log("[lsp] cliente conectado");
  let proc = null;
  let chain = Promise.resolve(); // conserva el orden de los mensajes mientras se espera al jdtls anterior

  async function onMessage(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
    if (!proc) {
      await stopCurrent();
      proc = startJdtls(ws, dataDirFor(buf.toString("utf8")));
      currentLsp = proc;
    }
    // Normalmente llega JSON sin cabeceras; si ya trae Content-Length, se reenvia tal cual.
    if (/^Content-Length:/i.test(buf.subarray(0, 16).toString("ascii"))) {
      proc.stdin.write(buf);
    } else {
      proc.stdin.write("Content-Length: " + buf.length + "\r\n\r\n");
      proc.stdin.write(buf);
    }
  }

  ws.on("message", (data) => { chain = chain.then(() => onMessage(data)).catch((e) => console.error("[lsp] " + e.message)); });
  ws.on("close", () => {
    console.log("[lsp] cliente desconectado");
    if (proc) { killGroup(proc, "SIGTERM"); if (currentLsp === proc) currentLsp = null; }
  });
}

// ---------- compilar y ejecutar ----------
function readInfo(file) {
  const src = fs.readFileSync(file, "utf8");
  const pkg = (/^\s*package\s+([\w.]+)\s*;/m.exec(src) || [])[1] || "";
  const name = path.basename(file, ".java");
  return {
    pkg,
    name,
    hasMain: /void\s+main\s*\(/.test(src),
    mainClass: pkg ? pkg + "." + name : name,
  };
}

// Sube desde el archivo hasta ~ buscando pom.xml / build.gradle(.kts).
function findProject(file) {
  let dir = path.dirname(file);
  for (;;) {
    if (fs.existsSync(path.join(dir, "pom.xml"))) return { kind: "maven", dir };
    if (["build.gradle", "build.gradle.kts"].some((f) => fs.existsSync(path.join(dir, f)))) {
      return { kind: "gradle", dir };
    }
    if (dir === HOME || path.dirname(dir) === dir) return null;
    dir = path.dirname(dir);
  }
}

// Raiz de fuentes para javac -sourcepath (carpeta que contiene el package).
function sourceRoot(file, pkg) {
  let dir = path.dirname(file);
  if (!pkg) return dir;
  const segs = pkg.split(".");
  const tail = path.join(...segs);
  if (dir.endsWith(path.sep + tail)) {
    for (let i = 0; i < segs.length; i++) dir = path.dirname(dir);
  }
  return dir;
}

// Solo estos comandos pueden ejecutarse; nunca algo que venga del cliente.
function buildSteps(file, info, outDir) {
  const proj = findProject(file);
  if (proj && proj.kind === "maven") {
    return [{ cmd: "mvn", args: ["-q", "compile", "exec:java", "-Dexec.mainClass=" + info.mainClass], cwd: proj.dir }];
  }
  if (proj && proj.kind === "gradle") {
    return [{ cmd: "gradle", args: ["run", "--console=plain", "-q"], cwd: proj.dir }];
  }
  const root = sourceRoot(file, info.pkg);
  return [
    { cmd: "javac", args: ["-encoding", "UTF-8", "-d", outDir, "-sourcepath", root, file], cwd: root },
    { cmd: "java", args: ["-cp", outDir, info.mainClass], cwd: root },
  ];
}

function handleRun(ws) {
  let child = null;
  let running = false;
  let stopped = false;

  const send = (o) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(o)); };
  const out = (stream, data) => send({ type: "out", stream, data });

  function killChild() {
    if (!child) return;
    try { process.kill(-child.pid, "SIGTERM"); } catch (e) { try { child.kill("SIGTERM"); } catch (_) {} }
  }

  function runStep(step) {
    return new Promise((resolve) => {
      out("info", "$ " + [step.cmd].concat(step.args).join(" ") + "\n");
      let c;
      try {
        c = spawn(step.cmd, step.args, { cwd: step.cwd, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      } catch (e) { out("stderr", e.message + "\n"); return resolve(127); }
      child = c;
      c.stdout.setEncoding("utf8");
      c.stderr.setEncoding("utf8");
      c.stdout.on("data", (d) => out("stdout", d));
      c.stderr.on("data", (d) => out("stderr", d));
      c.stdin.on("error", () => {});
      c.on("error", (e) => {
        out("stderr", "No se pudo ejecutar '" + step.cmd + "': " + e.message + "\n");
        child = null;
        resolve(127);
      });
      c.on("close", (code) => { child = null; resolve(code === null ? 130 : code); });
    });
  }

  async function run(msg) {
    running = true;
    stopped = false;
    let outDir = null;
    try {
      const file = fs.realpathSync(String(msg.path || ""));
      if (!inHome(file) || !file.endsWith(".java")) throw new Error("Ruta no permitida: " + file);
      const info = readInfo(file);
      if (!info.hasMain) throw new Error("El archivo no tiene un metodo main.");
      outDir = fs.mkdtempSync(path.join(os.tmpdir(), "acode-java-"));
      let code = 0;
      for (const step of buildSteps(file, info, outDir)) {
        code = await runStep(step);
        if (code !== 0 || stopped) break;
      }
      send({ type: "exit", code: stopped ? 130 : code });
    } catch (e) {
      out("stderr", e.message + "\n");
      send({ type: "exit", code: 1 });
    } finally {
      running = false;
      if (outDir) { try { fs.rmSync(outDir, { recursive: true, force: true }); } catch (e) {} }
    }
  }

  send({ type: "ready", version: VERSION }); // el plugin espera este saludo

  ws.on("message", (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    if (m.type === "run" && !running) run(m);
    else if (m.type === "stdin" && child) { try { child.stdin.write(String(m.data)); } catch (e) {} }
    else if (m.type === "stop") { stopped = true; killChild(); }
  });
  ws.on("close", () => { stopped = true; killChild(); });
}

// ---------- enrutado ----------
wss.on("connection", (ws, req) => {
  if ((req.url || "").startsWith("/run")) handleRun(ws);
  else handleLsp(ws);
});

wss.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    console.error("El puerto " + PORT + " ya esta en uso (¿puente anterior?). Cierralo con: pkill -f bridge  y vuelve a ejecutar start.sh");
    process.exit(1);
  }
  console.error(e);
});

wss.on("listening", () => console.log("bridge en ws://" + HOST + ":" + PORT + "/  (LSP)  y  /run  (ejecutar)"));
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => { if (currentLsp) killGroup(currentLsp, "SIGTERM"); process.exit(0); });
}
