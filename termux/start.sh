#!/data/data/com.termux/files/usr/bin/bash
# Escrito por KDS
# Uso: bash start.sh   (en Termux)
set -e
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "Falta node:  pkg install nodejs"; exit 1; }
command -v javac >/dev/null || echo "Aviso: falta javac (pkg install openjdk-25). El boton ▶ no podra compilar."
if ! ls "${JDTLS_HOME:-$HOME/jdtls}"/plugins/org.eclipse.equinox.launcher_*.jar >/dev/null 2>&1 && ! command -v jdtls >/dev/null; then
  echo "Aviso: no encuentro jdtls en ${JDTLS_HOME:-$HOME/jdtls}. El boton ▶ funciona, pero sin autocompletado. Instalalo con: bash install-jdtls.sh"
fi
command -v java >/dev/null || echo "Aviso: falta java (pkg install openjdk-25)."
[ -d node_modules/ws ] || npm install --no-audit --no-fund ws
termux-wake-lock 2>/dev/null || true
echo "Puente LSP + ejecutar en 127.0.0.1:${PORT:-2087}"
exec node bridge.js
