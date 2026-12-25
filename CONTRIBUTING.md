# Guía de contribución (`CONTRIBUTING.md`)

¡Gracias por tu interés en mejorar **EvenGain**! Este proyecto busca ofrecer una alternativa gratuita, abierta y confiable para mezcla y máster en **Ableton Live 12 (Max for Live)** sin licencias adicionales ni dependencias externas.

## Arquitectura del repositorio

| Archivo / Carpeta | Rol |
| :--- | :--- |
| `build_devices.mjs` | Generador fuente de verdad de `EvenGain.amxd`, empaquetador/parser `.amxd` y validadores (`validatePatcher`, `validatePresentationLayout`). |
| `EvenGain.amxd` | Artefacto binario compilado para Ableton Live 12 (no editar a mano; regenerar siempre con `npm run build`). |
| `evengain_router.js` | Enrutador automático LOM (`DeviceIO` → `Pre FX` propio) con verificación de lectura, debounce y protección de nombres duplicados. |
| `evengain_ui.js` | Renderizador de interfaz vectorial Cairo (`mgraphics`) usado como fondo (`background: 1`, `ignoreclick: 1`) debajo de los controles nativos transparentes. |
| `scripts/render_screenshots.mjs` | Renderiza capturas HiDPI reales (`docs/assets/*.png`) ejecutando `evengain_ui.js` directamente en Edge headless. |
| `test/evengain.test.mjs` | Pruebas de DSP (ITU-R BS.1770-4, True Peak 4×, RMS, Short-Term, Offset, gate de 50 ms, techo `-0.3 dBFS`), formato AMXD, layout e Info View. |
| `test/router.test.mjs` | Pruebas de máquina de estados LOM, concurrencia, warmup, nombres duplicados, racks y gating por DSP/SR. |
| `test/ui.test.mjs` | Pruebas de formato de texto, estados visuales, truncado por píxeles y ciclo de taps en `evengain_ui.js`. |

## Reglas técnicas obligatorias

1. **Compatibilidad total Max 8.6 y Max 9 (Live 12.0–12.2+)**
   - Usar **solo objetos nativos de Max/MSP** (sin `gen~`, sin `loudness~`, sin `v8.codebox`, sin externals ni `.maxpat` auxiliares).
2. **ES5 estricto en scripts de Max**
   - `evengain_router.js` y `evengain_ui.js` deben ser **ES5 puro** (`var`, `function`, sin `let`/`const`, arrow functions, template literals ni parámetros por defecto).
3. **Higiene de Max/MSP**
   - En `expr`: evitar `if()`, `max()`, `min()` y comas sin escapar; usar `maximum`, `clip` y booleanos con `numinlets` exactos.
   - Respetar el orden determinista **derecha a izquierda** con `t` (`trigger`), actualizando entradas frías antes que la entrada caliente (`0`).
   - En parámetros de solo lectura o temporales de sesión (como `Hold`), configurar `parameter_invisible: 2` para no bloquear sets guardados.
   - No colocar `panel` ni otros objetos `background: 1` cubriendo `ui_canvas` en el mismo plano.
4. **Cero secretos**
   - Nunca incluir archivos `.env`, credenciales ni datos personales/sets privados de Live en los commits.

## Flujo de desarrollo local

Requiere **Node.js ≥ 20** (no requiere `npm install` — cero dependencias de runtime o desarrollo).

```bash
npm run build        # Regenera EvenGain.amxd y valida grafo recursivo + layout 432×169 px
npm test             # Ejecuta toda la suite de pruebas (node --test)
npm run screenshots  # Regenera las capturas HiDPI en docs/assets/ (requiere Microsoft Edge)
```

> **Importante:** recuerda mantener `EvenGain.amxd`, `evengain_router.js` y `evengain_ui.js` en la misma carpeta al probar en Ableton Live 12.

## Checklist de prueba manual (Ableton Live 12)

Antes de abrir un PR que toque DSP, UI o autoruteo, prueba en Live 12:

- [ ] Pista de Audio con `Utility (-12 dB)` antes de `EvenGain` → `● Pre FX`, `Post` iguala a `Pre`.
- [ ] Batería (caja/bombo) con **Noise Gate** y golpes sueltos (Play/Stop repetido) → sin saltos a `+18 dB` ni clipping.
- [ ] **`Max TP`** arranca en `--.-` y guardar/cargar un preset no borra un pico real ya capturado.
- [ ] Pasar el cursor sobre cada control y medidor muestra su explicación en la **Vista de Información (Info View)** de Ableton.
- [ ] Modo `Target`, `Offset`, `Sensitivity`, `Hold`, `Bypass`, clic en `Max TP ↺` y selector `Tap:`.
- [ ] Pistas MIDI + Instrumento, Group, Return, Main/Master, Audio Effect Rack y nombres duplicados.

## Convenciones de Pull Request y commits

1. Crea una rama descriptiva (`feat/...`, `fix/...`, `docs/...`).
2. Si modificas `build_devices.mjs`, ejecuta `npm run build` para incluir el `EvenGain.amxd` actualizado y verifica `npm test`.
3. Si cambias `evengain_ui.js`, ejecuta `npm run screenshots` y revisa visualmente las imágenes en `docs/assets/`.
4. Usa mensajes de commit claros al estilo *Conventional Commits* (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`).
5. Actualiza `CHANGELOG.md` bajo `[Unreleased]` cuando corresponda.
