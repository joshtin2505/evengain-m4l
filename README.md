# EvenGain (`evengain-m4l`)

Alternativa gratuita y de código abierto a **Volume Buddy** para **Ableton Live 12 (Max for Live)**: compensación automática de ganancia basada en **LUFS (ITU-R BS.1770-4)** para mezclar y masterizar sin sesgo de volumen.

> *Free, open-source LUFS auto-gain Max for Live devices for Ableton Live 12 — built purely with native Max/MSP objects (no `gen~` license or external `.js` dependencies required).*

## Estado actual: `v0.1 Alpha`

Esta primera versión pública está construida y validada de forma programática y lista para pruebas en **Ableton Live 12** (ver nota de prueba manual más abajo).

### Qué incluye v0.1

- **`EvenGain_Send.amxd`**: Se coloca **antes** de tu cadena de efectos. Deja pasar el audio 100% intacto y envía la lectura de LUFS Pre-FX por uno de 8 buses (`Bus 1` a `Bus 8`).
- **`EvenGain.amxd`**: Se coloca **después** de tu cadena de efectos (o solo, en modo **Target**).
  - **Medición ITU-R BS.1770-4 multi-sample-rate**: coeficientes *K-weighting* dinámicos vía `dspstate~` para `44.1 / 48 / 88.2 / 96 / 176.4 / 192 kHz` y ventana rectangular *Momentary* de **400 ms** (`average~ 76800 absolute`).
  - **Modo `Match` (Pre vs Post)**: iguala automáticamente el volumen percibido de salida al Pre-FX recibido por el bus seleccionado. **Usa un solo `EvenGain_Send` por bus en todo el Live Set** (si duplicas una pista con un par `EvenGain`, cambia ambos dispositivos a otro bus libre).
  - **Modo `Target` (dispositivo único)**: apunta hacia un objetivo fijo en LUFS (`-36` a `-6`, por defecto **`-18 LUFS`**, dentro del rango de compensación `-24 dB` a `+18 dB`) sin necesidad de `EvenGain_Send`.
  - **Seguridad y estabilidad**: arranque en ganancia unidad (`0 dB`), estado `NO SEND` / `LINKED`, *watchdog* de `1500 ms` y reinicio seguro al cambiar de bus o al pasar de `Target` a `Match` (rampa suave a `0 dB` sin afectar `Target` cuando se pierde el emisor).
  - **Recall seguro**: inicialización con `live.thisdevice` (no sobreescribe parámetros guardados en el Live Set) y medidores ocultos de automatización (`parameter_invisible: 2`). **`Freeze` en v0.1 es solo de sesión** (`parameter_invisible: 2`) para evitar reabrir un proyecto bloqueado en `0 dB`.
  - **Controles**: `Smooth` (`50–2000 ms`), `Freeze` (solo sesión) y `Active / BYPASSED`.
- **100% Max/MSP nativo**: sin `gen~` ni archivos `.js` externos, para que cualquiera con Live 12 Suite pueda abrir, editar y guardar los `.amxd` sin licencia standalone de Max.

## Instalación y uso

1. Descarga o clona este repositorio.
2. Arrastra `EvenGain_Send.amxd` y `EvenGain.amxd` a una pista de audio en Ableton Live 12 (o cópialos en `User Library / Presets / Audio Effects / Max Audio Effect`).
3. **Modo Match**: pon `EvenGain_Send` al inicio de tu cadena (`Bus 1`) y `EvenGain` al final en modo `Match` con el mismo `Bus 1`.
4. **Modo Target**: usa únicamente `EvenGain` al final de la pista o del bus de mezcla/máster en modo `Target`.
5. Cuando termines de ajustar tus efectos, activa `Freeze` o copia el valor mostrado en `Gain` a un *Utility* de Live.

> **Nota v0.1 (por qué hay 2 `.amxd` ahora)**: Los archivos `.amxd` fueron generados con `build_devices.mjs` y validados mediante `npm test`. En **v0.1** se usan dos dispositivos (`EvenGain_Send` + `EvenGain`) para asegurar medición exacta y sin bucles de realimentación en cualquier punto de una cadena; en **v1.0/v1.1** exploraremos el modo **dispositivo único** nativo de Live 12 (`plugin~ 1 2 3 4` + `live.routing` / auto-emparejamiento).
>
> **Smoke test recomendado en Ableton Live 12**: verificar carga y reapertura de proyecto, pérdida del `Send` en modo `Match`, cambio `Target → Match` con Pre en silencio, y aislamiento al duplicar pistas usando buses distintos.

## Hoja de ruta (Roadmap)

- **v0.1 (actual)**: Alpha funcional, K-weighting multi-SR, ventana 400 ms, watchdog y tests automatizados.
- **v1.0**: Auto-emparejamiento Pre/Post por pista y cadena vía Live API (`canonical_parent`) con bus manual opcional, modo *Short-Term* (3 s), barra visual Δ LU, botón *Freeze → Apply to Utility* y protección de picos.
- **v1.1**: Alineación de latencia Pre/Post, A/B igualado en volumen y prototipo de dispositivo único / Rack preset.

## Desarrollo y pruebas

```bash
npm run build   # Regenera EvenGain_Send.amxd y EvenGain.amxd
npm test        # Ejecuta pruebas BS.1770-4, simulación LUFS, formato .amxd e higiene de patcher
```

## Licencia

MIT
