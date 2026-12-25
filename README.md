# EvenGain (`evengain-m4l`)

> Alternativa **gratuita y de código abierto** a *Volume Buddy* (NoirLabs) para **Ableton Live 12 (Max for Live)**: compensación automática de ganancia por **LUFS** + suite de medidores de salida en **un solo dispositivo** (`EvenGain.amxd`).

![Ableton Live 12](https://img.shields.io/badge/Ableton_Live-12-18181b?style=flat-square&logo=abletonlive&logoColor=fafafa)
![Max for Live](https://img.shields.io/badge/Max-8.6_%26_9_Native-18181b?style=flat-square)
![Version](https://img.shields.io/badge/version-0.5.1-34d399?style=flat-square)
![Tests](https://img.shields.io/badge/tests-24%2F24_passing-34d399?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-fafafa?style=flat-square&color=27272a)

![EvenGain v0.5.1 — Match Mode and Target + Hold Mode](docs/assets/evengain-hero.png)

---

## ¿Por qué EvenGain?

Al mezclar y masterizar (especialmente grabaciones en vivo, baterías o guitarras), nuestro oído suele preferir **lo que suena más fuerte** aunque no suene mejor. EvenGain elimina ese sesgo midiendo sonoridad **ITU-R BS.1770-4 (LUFS)** en tiempo real y compensando automáticamente la ganancia — todo dentro de **un solo plugin** con **cero dependencias externas**:

- **Un solo dispositivo (`EvenGain.amxd`)**: se inserta al final de tu cadena de efectos y se auto-enlaza al punto `Pre FX` de su propia pista o *Audio Effect Rack* mediante `plugin~ 1 2 3 4` + `DeviceIO`.
- **100% Max/MSP nativo + ES5 puro**: sin licencia de `gen~`, sin `loudness~` (solo Max 9) y sin externals. Editable en Live 12 Suite (Max 8.6 y Max 9).
- **UI utilitaria de alto contraste estilo shadcn/ui (`432 × 169 px`)**: fondo vectorial HiDPI (`jsui` + Cairo `mgraphics`) con controles nativos transparentes de Ableton Live encima para conservar **Info View (Vista de Información)**, automatización, mapeo MIDI/Push y entrada por teclado.
- **Seguridad DSP para baterías y Noise Gates (`v0.5.1`)**: detector rápido de presencia (50 ms) con congelación por caída, rampa asimétrica (bajada rápida de 30 ms) y techo de seguridad transparente a `-0.3 dBFS` solo en refuerzo.

---

## Capturas

| Modo `Match` (Pre-FX vs Post-FX) | Modo `Target` + `Hold` + Alerta True Peak |
| :---: | :---: |
| ![EvenGain Match Mode](docs/assets/evengain-match.png) | ![EvenGain Target and Hold Mode](docs/assets/evengain-target-hold.png) |

### En vivo dentro de Ableton Live 12

![EvenGain v0.5.1 corriendo en Ableton Live 12](docs/assets/evengain-live12-real.png)

---

## Referencia de controles y medidores

Todos los controles y medidores muestran su explicación en español directamente en la **Vista de Información (Info View)** nativa de Ableton Live (esquina inferior izquierda) al pasar el cursor encima.

| Elemento | Función | Interacción / Rango |
| :--- | :--- | :--- |
| **`Match \| Target`** | Cambia entre igualar `Post-FX` a `Pre-FX` (`Match`) o apuntar a un nivel LUFS fijo (`Target`). | Selector segmentado (`mode_tab`, automatizable). |
| **Badge de estado (`● Pre FX`)** | Muestra el estado del autoruteo (`Pre FX`, `Warm`, `Linking`, `Dup Trk`, `DSP Off`, etc.). | Clic para forzar un re-enlace manual. |
| **Ganancia protagonista (`+2.3 dB`)** | Compensación actual en dB aplicada por EvenGain. | Rango seguro `[-24.0, +18.0 dB]`. |
| **`Pre` / `Target` y `Post` (LUFS)** | Sonoridad momentánea (`400 ms`) de referencia y de salida ya compensada. | Lecturas en `--.-` cuando hay silencio (`≤ -70`). |
| **`Offset`** | Ajuste fino sumado después del cálculo automático (útil para compensación artística). | Arrastrar / escribir `-12.0` a `+12.0 dB` (doble clic → `0.0`). |
| **`Target`** | Nivel objetivo de sonoridad para el modo `Target`. | Arrastrar / escribir `-36.0` a `-6.0 LU` (doble clic → `-18`). |
| **`Bypass`** | Desactiva la compensación y fija `0.0 dB` dejando los medidores activos. | Botón toggle automatizable. |
| **`Sensitivity`** | Tiempo de suavizado al subir ganancia (`50–2000 ms`); las bajadas responden en `30 ms`. | Slider horizontal (doble clic → `300 ms`). |
| **`Hold`** | Congela la ganancia actual para mezclar sin movimiento. | **Solo de sesión** (`parameter_invisible: 2`, no bloquea sets guardados). |
| **`Short`** | **LUFS Short-Term** (`3.0 s` = `30 × 100 ms`) sobre la salida compensada. | Solo lectura. |
| **`RMS`** | Nivel medio de energía estéreo (`300 ms`) en `dBFS`. | Solo lectura. |
| **`True Peak`** | **True Peak 4× (`dBTP`)** ITU-R BS.1770-4 Anexo 2 Tabla 3 (rojo si `> -1.0 dBTP`). | Solo lectura. |
| **`Max TP ↺`** | Pico True Peak máximo retenido desde el último reinicio. | Clic para reiniciar a `--.-`. |
| **`Tap: Pre FX`** | Punto de escucha auxiliar en modo `Match`. | Clic para alternar taps disponibles o re-enlazar. |
| **Barras `L / R`** | Medidores de pico nativos (`live.meter~`) tras la compensación. | Solo lectura (`-70` a `+6 dB`). |

---

## Arquitectura DSP y de seguridad

```mermaid
flowchart LR
    IN["plugin~ 1 2 3 4"] -->|"ch 1-2 (Post-FX)"| POSTK["K-Weighting + 400 ms / 50 ms"]
    IN -->|"ch 3-4 (Pre-FX autoruteado)"| PREK["K-Weighting + 400 ms / 50 ms"]
    POSTK --> TICK["metro 25 · Pre→Post sincronizado"]
    PREK --> TICK
    TICK --> GATE["calc_gate (piso -38 LUFS, caída <= 6 dB)"]
    GATE --> DIFF["calc_diff + Offset · clip [-24, +18 dB]"]
    DIFF --> RAMP["change 0. · bajada 30 ms / subida smooth"]
    RAMP --> CEIL["Techo boost-only -0.3 dBFS (slide~ 1 2400)"]
    IN -->|"ch 1-2"| MUL["*~ safe_gain"]
    CEIL --> MUL
    MUL --> OUT["plugout~ 1 2"]
    MUL --> MTR["OUTPUT: LUFS M/S · RMS · True Peak 4× · L/R"]
```

- **Frecuencias de muestreo soportadas**: `44.1`, `48`, `88.2`, `96`, `176.4` y `192 kHz` (coeficientes biquad BS.1770-4 exactos y ventanas escaladas dinámicamente).
- **Protección contra Noise Gates y golpes aislados (`v0.5.1`)**: congela la medición al instante cuando una puerta de ruido corta la señal o un golpe decae rápido, evitando que el silencio acumule `+18 dB` en `hold_db`.
- **Autoruteo seguro (`evengain_router.js`)**: lectura verificada de `routing_type` y `routing_channel`, warmup de `420 ms`, peticiones serializadas con timeout de `500 ms`, bloqueo seguro ante nombres de pista/cadena duplicados y observadores con debounce.

---

## Instalación y uso

1. Descarga o clona este repositorio y mantén estos **3 archivos juntos en la misma carpeta**:
   - `EvenGain.amxd`
   - `evengain_router.js`
   - `evengain_ui.js`
   *(Opcional: cópialos a `User Library / Presets / Audio Effects / Max Audio Effect` o abre el dispositivo en Max desde Live 12 y pulsa **Freeze → Save** para incrustar los dos `.js` en un solo `.amxd`.)*
2. Arrastra **`EvenGain.amxd`** al final de tu cadena de efectos en Ableton Live 12.
3. En modo **`Match`**, espera ~0.5 s hasta ver el badge verde **`● Pre FX`**.
4. Activa el panel de **Vista de Información (Info View)** de Ableton Live (`Shift + ?` o el triángulo en la esquina inferior izquierda) para ver la explicación de cada control al pasar el cursor.

### Consejos prácticos de mezcla

- **Noise Gate en caja / bombo**: si usas una puerta de ruido con mucho sangrado en batería y activas modo `Match`, `Pre FX` mide *golpe + sangrado* y `Post FX` mide *solo golpe* (menos energía total promedio). Para resultados más naturales, coloca la puerta de ruido **después** de igualar tu EQ/compresión con EvenGain, o pulsa **`Hold`** una vez igualado el golpe.
- **`Sample Peak (dBFS)` vs `True Peak (dBTP)`**: el pico digital discreto se llama *Sample Peak* (`dBFS`, como las barras de pista de Ableton); *True Peak* (`dBTP`) estima el pico real tras reconstruir la onda entre muestras (por eso suele marcar un poco más alto).
- **Comparación con Youlean Loudness Meter**: **`Post`** muestra *Momentary LUFS* (400 ms) y **`Short`** muestra *Short-Term LUFS* (3 s) tras la compensación. El número principal grande de Youlean suele ser *Integrated LUFS* (promedio de toda la canción con *gating*).

---

## Checklist de prueba manual (Ableton Live 12)

- [ ] Pista de Audio con `Utility (-12 dB)` antes de `EvenGain` → `● Pre FX`, `Post` iguala a `Pre`.
- [ ] Caja o bombo con **Noise Gate** y golpes aislados (Play/Stop repetido) → sin saltos a `+18 dB` ni clipping.
- [ ] `Max TP` arranca en `--.-` y guardar/cargar un preset no borra un pico real.
- [ ] Pasar el cursor sobre cada control y medidor muestra su descripción en **Info View**.
- [ ] Probar en pistas **MIDI + Instrumento**, **Group**, **Return**, **Main/Master**, **Audio Effect Rack** y pistas con nombres duplicados.

---

## Desarrollo y pruebas

Requiere **Node.js ≥ 20** (cero dependencias npm).

```bash
npm run build        # Regenera EvenGain.amxd (valida grafo recursivo + layout 432×169 px)
npm test             # Ejecuta 24 pruebas (DSP BS.1770-4, True Peak 4×, ceiling, router ES5, UI)
npm run screenshots  # Regenera las capturas HiDPI en docs/assets/ (requiere Microsoft Edge)
```

Consulta [CONTRIBUTING.md](CONTRIBUTING.md) para reglas técnicas (ES5 estricto, compatibilidad Max 8.6/9, higiene `expr` y orden derecha-a-izquierda) y [CHANGELOG.md](CHANGELOG.md) para el historial completo.

---

## Hoja de ruta

- [x] **`v0.1`** — Par `Send + Main` (`Bus 1–8`, BS.1770-4 multi-SR).
- [x] **`v0.2`** — Dispositivo único `EvenGain.amxd` con autoruteo `DeviceIO`.
- [x] **`v0.3`** — Suite de medidores `OUTPUT` (`Offset`, `LUFS S`, `RMS`, `True Peak 4×`, `L/R`).
- [x] **`v0.4`** — UI vectorial Cairo `mgraphics` (`evengain_ui.js`).
- [x] **`v0.5`** — Rediseño híbrido estilo shadcn/ui + Vista de Información nativa de Ableton + fix de ventana negra, `tap_cmd_route` y `Max TP`.
- [x] **`v0.5.1`** — Protección DSP de 3 capas para Noise Gates y golpes aislados.
- [ ] **`v1.0`** — Persistencia opcional de `Hold` + *Apply to Utility*, calibración de latencia Pre/Post, lectura opcional `Sample Peak (dBFS)` e *Integrated LUFS* con *gating*.

---

## Licencia

Distribuido bajo la licencia [MIT](LICENSE). Copyright (c) 2026 Justin Castro Perez.
