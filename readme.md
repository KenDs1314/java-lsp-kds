# Java LSP (Termux): puente para Acode

**Escrito por KDS**

Conecta Acode con jdtls en Termux (autocompletado) y compila y ejecuta Java.

Pensado para **Java 25**. Comprueba la versión con `java -version` y `javac -version`.

## Instalación

1. En Termux, instala lo necesario:

```bash
pkg update
pkg install nodejs openjdk-25 wget
```

2. Instala jdtls en `~/jdtls` (necesario para el autocompletado):

```bash
mkdir -p ~/jdtls && cd ~/jdtls
wget https://download.eclipse.org/jdtls/snapshots/jdt-language-server-latest.tar.gz
tar -xzf jdt-language-server-latest.tar.gz
```

3. Copia la carpeta `termux/` del ZIP dentro de `~`, por ejemplo como `~/puente`.
4. En Acode, instala el ZIP del plugin desde Plugins, opción de instalar desde archivo local.

La primera vez, `start.sh` instala la librería `ws` (requiere internet).

## Uso

1. En Termux, escribe `axs` (terminal de Acode) y deja la sesión abierta.
2. En otra sesión:

```bash
cd ~/puente
bash start.sh
```

3. En Acode, abre un archivo `.java` de una carpeta dentro de `~` de Termux.
4. Pulsa ▶ (o Ctrl+F5) para compilar y ejecutar.

## Funciones

- En un `.java` vacío aparece un selector: clase, clase con main, interfaz, enum, record o vacío.
- Con `pom.xml` usa Maven (`pkg install maven`); con `build.gradle` usa Gradle (`pkg install gradle`); si no, `javac` y `java`.
- El panel de salida permite escribir entrada (`Scanner`), detener y limpiar.

## Problemas comunes

- **Puerto 2087 en uso:** `pkill -f bridge` y vuelve a ejecutar `bash start.sh`.
- **No hay autocompletado:** comprueba que exista `~/jdtls/plugins`.
- **Memoria:** para darle más a jdtls, `JDTLS_XMX=1g bash start.sh`.

## Archivos

- `bridge.js`: el puente principal (LSP y ejecutar).
- `start.sh`: arranca `bridge.js`.
- `puente.java`: versión alternativa, solo autocompletado. No se usa con `start.sh`.

---
© KDS
