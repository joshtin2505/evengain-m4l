# Changelog

Todos los cambios notables de **EvenGain (`evengain-m4l`)** se documentan en este archivo siguiendo el formato [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y [Versionado Semántico](https://semver.org/lang/es/).

## [Unreleased]

### Planificado (`v1.0.0`)
- Persistencia opcional de estado `Hold` con confirmación explícita y botón *Apply to Utility*.
- Calibración/compensación de latencia entre ramas Pre-FX y Post-FX.
- Medidor opcional `Sample Peak (dBFS)` junto a `True Peak (dBTP)`.
- Gating absoluto/relativo completo ITU-R BS.1770-4 para lectura *Integrated LUFS* y comparación directa con medidores comerciales.

## [0.5.1] - 2026-12-25

### Corregido
- **Protección DSP de 3 capas contra picos por Noise Gate y golpes aislados** (redoblante/bombo):
  - **Gate rápido de presencia (50 ms) + congelación por caída**: reloj sincronizado `metro 25` (`t b b b b`) sobre `Pre Fast`, `Post Fast`, `Pre 400` y `Post 400`. El cálculo se congela de inmediato cuando cualquiera de las ramas cae de `-38 LUFS` o baja más de `6 dB` respecto a su promedio de 400 ms, evitando que se acumule `+18 dB` durante colas o silencios de puertas de ruido.
  - **Rampa asimétrica con supresión de duplicados**: `change 0.` + `ramp_cmp` aplica bajadas rápidas (`30 ms`) al detectar recortes y mantiene subidas suaves según `Sensitivity`.
  - **Techo de seguridad transparente solo en refuerzo (`-0.3 dBFS` / `0.966`)**: `slide~ 1 2400` + `!/~ 0.966` + `minimum~ 1.` evita disparos súbitos desde la muestra 0 cuando EvenGain está reforzando ganancia, dejando intactos `Bypass`, atenuaciones y señales limpias por debajo de `-0.3 dBFS`.
- Declaración exacta de puertos de `gain_change` (`change 0.` con `numinlets: 1`).

### Añadido
- Pruebas unitarias en `test/evengain.test.mjs` para el gate de 50 ms con caída y el techo de seguridad a `-0.3 dBFS` (24/24 pruebas).
- Documentación de proyecto: `CHANGELOG.md`, `CONTRIBUTING.md`, `LICENSE` (MIT) y capturas HiDPI reales generadas desde `evengain_ui.js` en `docs/assets/`.

## [0.5.0] - 2026-12-25

### Añadido
- **Rediseño híbrido estilo shadcn/ui (`432 × 169 px`)**: paleta monocromática de alto contraste (zinc-950 `#09090B` / zinc-900 `#18181B` / zinc-800 `#27272A` / blanco `#FAFAFA` con acentos semánticos esmeralda/ámbar/rojo), tipografía ampliada (`10.5–24 px`) a altura completa y filas alineadas en la tarjeta `OUTPUT`.
- **Vista de Información (Info View) nativa de Ableton Live**: 15 controles/zonas nativas transparentes (`live.tab`, `live.numbox`, `live.slider`, `live.text`, `live.comment`) con `annotation_name` y `annotation` en español, además de `annotation` en `live.meter~` (`L/R`), sin barra interna inferior.
- **Píldora nativa de selección `Tap:`** integrada en `evengain_ui.js` y controlada por `tap_btn` transparente.

### Corregido
- **Ventana negra en Live 12**: `bg_main` (`panel`, `background: 1`) se solapaba con `ui_canvas` (`background: 1`); restringido a la franja derecha de los medidores (`x=400..432`) y ubicado al final de `boxes`.
- **Pérdida del comando `set` en el selector de tap**: reemplazado `prepend tap_menu` por `tap_cmd_route` (`route clear append set`) hacia `tap_clear`, `tap_append` y `tap_select`.
- **Transitorio inicial en `Max TP`**: reinicio único retardado (`loadbang` → `delay 500` → `msg_tp_rst`) en lugar de `live.thisdevice`, evitando borrar picos reales al guardar/cargar presets.
- **Desbordamiento de etiquetas**: truncado por ancho medido en píxeles (`truncateToWidth` con `mgraphics.text_measure`).
- Transparencia completa en `smooth_dial` (`focusbordercolor` y `trioncolor`).
- Actualización de etiqueta `Tap` solo tras confirmación del router (`tap_select`).

## [0.4.0] - 2026-12-25

### Añadido
- Interfaz vectorial HiDPI personalizada con Cairo `mgraphics` en `evengain_ui.js` (`jsui`, ES5 puro), iconos vectoriales para `Bypass` y `Hold` y formato `--.-` limpio durante silencio.
- Sincronización bidireccional con parámetros nativos de Ableton Live (`mode_tab`, `target_dial`, `offset_dial`, `smooth_dial`, `bypass_btn`, `freeze_btn`) conservando automatización, mapeo MIDI y recall del Set.
- Suite de pruebas `test/ui.test.mjs`.

## [0.3.0] - 2026-12-25

### Añadido
- Suite de medidores de salida (`OUTPUT`): **LUFS Short-Term (3.0 s)** (`average~` 100 ms + `zl.stream 30`), **RMS estéreo (300 ms)** y **True Peak 4× (dBTP)** conforme a ITU-R BS.1770-4 Anexo 2 Tabla 3 en subparches embebidos (`p eg_tp_l`, `p eg_tp_r`) con `Max TP` y botón de reinicio.
- Barras estéreo `L / R` (`live.meter~`).
- Control **`Gain Offset`** (`±12 dB`) sumado antes del límite seguro `[-24, +18 dB]`.

## [0.2.0] - 2026-12-25

### Cambiado
- **Unificación en un solo dispositivo (`EvenGain.amxd`)**: `plugin~ 1 2 3 4` + enrutador automático ES5 `evengain_router.js` (`DeviceIO` → `Pre FX` de la propia pista/rack) con verificación de lectura, warmup de `420 ms`, peticiones serializadas con timeout de `500 ms`, protección ante nombres duplicados en todo el Set y observadores con debounce.

### Eliminado
- Dispositivo auxiliar `EvenGain_Send.amxd` (reemplazado por autoruteo en dispositivo único).

## [0.1.0] - 2026-12-25

### Añadido
- Primera versión funcional en dos dispositivos (`EvenGain_Send.amxd` + `EvenGain.amxd`) comunicados por `Bus 1–8`.
- Medición **LUFS Momentary (400 ms)** multi-frecuencia de muestreo (`44.1`–`192 kHz`) según coeficientes exactos ITU-R BS.1770-4 en objetos nativos de Max/MSP.
- Modos `Match` y `Target`, control `Sensitivity`, `Bypass`, `Hold` de sesión (`parameter_invisible: 2`) e inicialización segura vía `live.thisdevice`.
- Generador determinista `build_devices.mjs`, validador recursivo `validatePatcher` y pruebas `test/evengain.test.mjs`.
