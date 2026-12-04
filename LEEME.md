# PanelMC

Panel para alojar servidores de Minecraft Java en tu propia computadora y jugar con amigos por internet.

## Qué necesitas

- Windows 10/11, macOS o Linux.
- [Node.js](https://nodejs.org) versión LTS (18 o superior). Es lo único que tienes que instalar.
- Java **no** hace falta: PanelMC descarga la versión correcta solo.
- Recomendado: 8 GB de RAM o más en el ordenador.

## Cómo abrirlo

- **Windows:** doble clic en `iniciar-windows.bat`.
- **Mac:** doble clic en `iniciar-mac.command` (la primera vez: clic derecho, Abrir).
- **Linux:** `./iniciar-linux.sh`

Se abre el navegador en http://localhost:8080. Deja la ventana negra abierta mientras juegas; al cerrarla con Ctrl+C los servidores se guardan y se apagan bien.

## Gráficas de uso

La pestaña **Uso** de cada servidor muestra en tiempo real (últimos 5 min, 15 min o 1 hora):

- **TPS**: la velocidad del juego. 20 es perfecto; por debajo de 18 se nota lag. Funciona con Paper, Forge, NeoForge y Vanilla/Fabric 1.20.3 o superior. PanelMC lo consulta cada 10 s sin llenar la consola.
- **Jugadores conectados**.
- **CPU** del servidor (como parte de toda la CPU de tu computadora) y **RAM** que usa, con la línea del límite que le diste.

Arriba aparecen avisos si hay lag, si la memoria está casi llena o si la computadora va al límite, con qué hacer en cada caso. Pasa el ratón por una gráfica para ver el valor exacto.

## Contraseña

La primera vez que abres PanelMC te pide crear una contraseña (mínimo 8 caracteres). Después la pide cada vez que entras; puedes marcar "Recordarme 30 días". Tras 5 intentos fallidos hay que esperar unos segundos antes de probar otra vez. Puedes cambiarla o cerrar sesión desde la barra lateral.

¿La olvidaste? Cierra PanelMC y ejecuta en su carpeta:

```
node server.js --reset-password
```

Al abrirlo de nuevo te pedirá crear una nueva.

## Copias de seguridad

Cada servidor tiene una pestaña **Copias**:

- **Automáticas** cada 12 h por defecto (puedes elegir 1, 3, 6, 12 o 24 h, o desactivarlas) y se guardan las últimas 10. Solo se hacen si el servidor se usó desde la última copia.
- **Crear copia ahora** en cualquier momento, incluso con el servidor encendido (PanelMC guarda el mundo y pausa el guardado mientras copia).
- Antes de **cambiar de versión** o de **restaurar**, se hace una copia de seguridad extra por si acaso.
- **Restaurar** con un clic (con el servidor apagado), **Descargar** el archivo o **Borrar**.

Las copias están en `datos/copias/<servidor>/`. Para protegerte también si se estropea el disco, descarga de vez en cuando una copia a otro sitio (USB, nube).

## Seguridad

- El panel solo se abre desde esta computadora (escucha en 127.0.0.1) y pide contraseña.
- Bloquea a páginas web externas que intenten controlarlo a escondidas (protección contra DNS rebinding y CSRF, y cabeceras de seguridad).
- Todo lo que descarga va por HTTPS y, cuando el origen publica la huella (Mojang, Paper, Java, Forge, NeoForge, Modrinth, CurseForge), se comprueba antes de instalarlo.
- La contraseña se guarda cifrada con scrypt; `datos/config.json` solo lo puede leer tu usuario.
- Los servidores nuevos se crean con lista blanca activada. En "Jugar con amigos" verás un aviso si algún servidor no la tiene o acepta cuentas no oficiales.
- En versiones Vanilla anteriores a 1.18.1 (vulnerables a Log4Shell) aplica una mitigación y muestra un aviso.

## Idioma

PanelMC está en español, inglés, portugués, francés y alemán. Cámbialo con el selector **Idioma** abajo a la izquierda; la app recuerda tu elección y los mensajes del servidor y la consola de PanelMC también salen en ese idioma. La primera vez usa el idioma de tu navegador.

Para añadir otro idioma, edita `public/i18n.js`: añade el código en `LANGS` y una columna más en cada línea.

## Crear y jugar

1. Pulsa **Nuevo servidor**, elige Paper (recomendado) o Vanilla y la versión, acepta el EULA y crea.
2. Espera a que termine la descarga y pulsa **Iniciar**. Cuando ponga **Encendido** ya puedes entrar.
3. Tú entras desde Minecraft con la dirección `localhost` (o `localhost:PUERTO` si no es 25565).

## Ajustes del servidor

En la pestaña **Ajustes** de cada servidor:

- **General:** nombre, puerto, MOTD, iniciar solo al abrir PanelMC y reiniciar solo si se cae.
- **Rendimiento:** RAM máxima (barra) e inicial, optimización de Java (flags de Aikar), argumentos extra de Java, distancias de visión y simulación, alcance de entidades, tiempo máximo por tick.
- **Versión:** cambia a otra versión o entre Paper y Vanilla sin perder el mundo (el jar anterior queda como copia). Bajar de versión puede romper el mundo: haz copia antes.
- **Mundo, Jugadores, Red:** tipo de mundo, semilla, estructuras, Nether, mobs, lista blanca, permisos de op, inactividad, compresión de red, límite de paquetes...
- **Avanzado:** edita `server.properties` a mano.

La mayoría de cambios se aplican al reiniciar el servidor.

## Mods y plugins

Al crear un servidor elige el tipo:

- **Paper:** plugins (los amigos no instalan nada).
- **Fabric**, **NeoForge** o **Forge:** mods. PanelMC descarga e instala el cargador correcto para la versión elegida.

En la pestaña **Mods** (o **Plugins**) de cada servidor puedes:

- Buscar e instalar desde **Modrinth** (sin cuenta) o **CurseForge**. Solo salen mods compatibles con la versión y el cargador del servidor, y se instalan también sus dependencias obligatorias. Instalar otra vez un mod lo actualiza.
- **CurseForge** pide una clave de API gratuita: créala en https://console.curseforge.com y pégala en la pestaña Mods. Se guarda solo en tu computadora. Algunos autores no permiten la descarga desde otras apps; en ese caso PanelMC te da el enlace para bajarlo y subirlo con **Subir .jar**.
- Subir tus propios `.jar`, activar, desactivar o quitar mods.

Con mods, tus amigos deben tener el mismo cargador (Fabric/NeoForge/Forge), la misma versión de Minecraft y los mismos mods en su juego. Lo más fácil es compartirles la carpeta `mods` (botón **Abrir carpeta**).

## Modpack para tus amigos

En la pestaña **Mods** pulsa **Exportar modpack para amigos**. Se descarga un archivo `.mrpack` con los mods del servidor y el cargador correcto (Fabric, Forge o NeoForge). Tus amigos lo abren con **Modrinth App** o **Prism Launcher** (Añadir instancia > Importar) y en un clic tienen lo mismo que el servidor. Los mods descargados desde Modrinth se bajan de Modrinth; los demás van dentro del archivo. Los mods que solo funcionan en el servidor no se incluyen.

## Archivos

La pestaña **Archivos** te deja navegar por la carpeta del servidor, editar configs (`.properties`, `.json`, `.yml`, `.toml`...) con Ctrl+S para guardar, subir, descargar (las carpetas se bajan en .zip), renombrar y borrar. Para usar otro mundo: apaga el servidor, pulsa **Subir .zip y descomprimir** con el mundo en .zip y elige su carpeta en Ajustes > Mundo. El panel no deja salir de la carpeta del servidor ni tocar el mundo mientras está encendido.

## Tareas programadas

En la pestaña **Tareas** puedes añadir reinicios, copias, mensajes a los jugadores, comandos, encendidos y apagados, a una hora concreta (eligiendo los días) o cada X minutos. Los reinicios y apagados avisan en el chat 1 minuto y 10 segundos antes. Pulsa **Guardar tareas** para aplicarlas. Solo se ejecutan mientras PanelMC está abierto.

## Avisos por Discord

Pulsa **Avisos de Discord** en la barra lateral, pega la URL de un webhook de tu canal (Ajustes del canal > Integraciones > Webhooks > Nuevo webhook > Copiar URL) y elige qué avisar: cuando un servidor arranca, se apaga, se cae, entra o sale alguien, o falla una copia. Con **Enviar prueba** compruebas que llega. Si un servidor no quieres que avise, desmarca la casilla en Ajustes > General.

## Modo Cracked (amigos con launchers no premium)

En Ajustes > Jugadores pulsa **Activar Cracked** con el servidor apagado. En un solo paso el panel desactiva la verificación de cuentas de Mojang (`online-mode=false`), adapta la lista blanca y los op a los nuevos identificadores de jugador, e instala un plugin de registro con contraseña: **AuthMe Reloaded** en Paper y **EasyAuth** en Fabric o NeoForge. La primera vez cada jugador escribe `/register contraseña contraseña` y después, al entrar, `/login contraseña`.

Riesgos: sin verificación, cualquiera puede entrar con el nombre que quiera, también el tuyo. Por eso, entra tú primero y registra tu nombre antes de pasar la dirección, sigue usando la lista blanca y no publiques la dirección. Forge y Vanilla no tienen un plugin de registro automático, así que allí el modo Cracked queda sin protección (el panel te avisa antes de activarlo). Si lo desactivas, todo vuelve a como estaba y el plugin queda desactivado.

**Proteger tu nombre.** Con Cracked activado aparece **Proteger nombres con contraseña**: escribe tu nombre exacto de Minecraft y una contraseña (mínimo 8 caracteres) y pulsa Proteger. Si el servidor está apagado, el panel lo registra en cuanto arranca, antes de que entre nadie. Haz lo mismo con tus op (el panel te avisa de los que faltan). La contraseña no se guarda en el panel ni se muestra en la consola.

Además, el panel ajusta el plugin automáticamente:
- Desactiva el inicio de sesión automático por IP. Con el túnel todos tus amigos llegan con la misma IP, y sin esto alguien podría entrar con tu nombre justo después de que salgas.
- Permite que cada amigo se registre aunque compartan IP.
- Expulsa a quien entre con un nombre protegido escrito con otras mayúsculas ("vic" en vez de "Vic").
- Nadie puede usar comandos, tampoco los op, hasta hacer /login.

**Nombres reservados.** En el mismo apartado puedes excluir cualquier nombre para que nadie lo use. Diferencia con `/register`: `/register` pone contraseña a un nombre y entra quien la sepa. Reservar desde el panel bloquea el nombre para todos, sin contraseña: nadie entra con él ni con el mismo nombre cambiando mayúsculas. Sirve para nombres de amigos que no juegan aquí, o para "admin", "owner"... Para tu propio nombre usa Proteger. Quitas una reserva con la ×.

Cada jugador también puede reservar el suyo desde el juego: después de hacer `/login` escribe `!reservar` en el chat (o `!reserve`, `!reserver`, `!reservieren`). Así, además de su contraseña, nadie podrá entrar con su nombre cambiando mayúsculas. Con `!liberar` lo quita. Solo funciona en Paper, Fabric o NeoForge, porque el chat está bloqueado hasta hacer /login y así nadie puede reservar el nombre de otro.

## Que entren tus amigos

Abre **Jugar con amigos**:

- **Túnel playit.gg (recomendado):** pulsa Activar túnel, abre el enlace que aparece para vincular tu ordenador a una cuenta gratis de playit.gg, crea allí un túnel *Minecraft Java* hacia el puerto de tu servidor y pasa la dirección que te da (termina en `joinmc.link` o `ply.gg`). No hay que tocar el router. En Mac instala playit tú desde https://playit.gg/download y pega la ruta en el panel.
- **Misma Wi‑Fi:** usa la IP local que muestra el panel.
- **Abrir puerto:** redirige el puerto TCP del servidor en tu router a este ordenador y comparte tu IP pública.

Consejo de seguridad: activa **Lista blanca** en Ajustes y añade a tus amigos en la pestaña Jugadores. Así nadie más puede entrar aunque encuentre la dirección.

## Dónde está todo

- `datos/servidores/<nombre>/`: cada servidor, con su mundo (`world`), `plugins` (Paper) y `server.properties`. Haz copias de esta carpeta para guardar tu mundo.
- `datos/java/`: Java descargado.
- `datos/herramientas/`: playit.

El panel solo se puede abrir desde este ordenador (escucha en 127.0.0.1). Puedes cambiar su puerto con la variable `PANEL_PORT`.
