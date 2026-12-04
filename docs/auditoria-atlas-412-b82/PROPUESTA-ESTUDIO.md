# Propuesta de espacio de producción integrado

**Para aprobación.** El flujo cotidiano se concentra en Estudio. Inicio, Smart Session, Sistema y Exportación conservan entradas propias. Los proyectos y los perfiles de trabajo siguen usando las operaciones actuales.

```text
┌─────────────────────────────────────────────────────────────────────────────┐
│ Proyecto             ⏮  ■  ▶  ●   01:12.520  ↻   120 BPM  ♩  Preconteo ▾ │
│ Fuente para Grabar  VSTi · Piano → Cámara 2       Guardar       Exportar    │
├──────────────┬───────────────────────────────────────────┬──────────────────┤
│ Browser      │ Monitor audiovisual                        │ Inspector        │
│ Buscar…      │ ┌──────────────────┐ ┌──────────────────┐ │ Cámara 2         │
│ Instrumentos │ │ Cámara 1         │ │ Cámara 2 activa  │ │ Toma · Entrada   │
│ Efectos      │ └──────────────────┘ └──────────────────┘ │ Insertos · Video │
│ Archivos     ├───────────────────────────────────────────┤                  │
│              │ Línea de tiempo   | 1   | 2   | 3   | 4    │ Ganancia · Paneo │
│ Piano        │ Cámara 1          ├───── Toma 01 ──────┤   │ Sincronía A/V    │
│ EQ           │ Cámara 2          │     ├─ Toma 02 ──┤     │                  │
│              │ Piano MIDI        ├──────── MIDI ─────┤    │                  │
├──────────────┴───────────────────────────────────────────┴──────────────────┤
│ Mezclador ▾        Cámara 1      Cámara 2      Piano        Bus       Máster │
│ Insertos           EQ           FX           Instrumento                   │
└─────────────────────────────────────────────────────────────────────────────┘
```

## Decisiones de flujo

- **Transporte.** Play, Stop, Grabar, cursor, tempo, loop y preconteo permanecen visibles. La fuente y el destino de grabación aparecen juntos, incluyendo propietario y canal de entrada cuando hay ambigüedad. Ensayo conserva su selector independiente.
- **Selección compartida.** Seleccionar un cuadro, pista, clip o fader enfoca la misma pista. Cambiar selección deja armado y monitorización intactos. Elegir «Grabar aquí» aplica el destino solo al confirmar el comando. El inspector muestra controles de la selección y conserva acceso a trim, sincronía A/V y ruteo.
- **Plugins.** Un catálogo con búsqueda y favoritos reemplaza los recorridos repetidos para crear, asignar o abrir. Arrastrar un instrumento a una pista compatible lo asigna. Hacer doble clic en el plugin cargado abre su editor nativo. Un editor externo conserva su ventana si el plugin lo exige.
- **Edición.** La línea de tiempo permanece debajo del monitor. Seleccionar una toma habilita sus controles de sincronía, clips y reemplazo en el mismo contexto. Piano Roll y rack de insertos pueden ocupar el dock inferior conservando cursor y selección.
- **Mezclador.** El dock actual se reutiliza con altura ajustable, plegado sin reservar espacio y retorno al último tamaño. Las pestañas internas muestran Mezcla, Piano Roll e Insertos de la pista. Los buses y el máster siguen visibles al expandir.
- **Tamaños.** En pantallas anchas, Browser y Categoría del Inspector se muestran a los lados. En un portátil se priorizan monitor y línea de tiempo. Browser e Inspector se abren como paneles laterales acoplados de uno en uno. El mezclador permanece accesible sin cubrir el transporte. Plegado, tamaños y foco se guardan por espacio.
- **Accesibilidad.** Navegación secuencial entre transporte, pistas, inspector y dock. Separadores operables con flechas y etiquetas. Estado de armado, Solo, Mute, fuente y error legible sin depender del color. Al abrir un editor se devuelve el foco al control de origen al cerrarlo.

## Presupuesto de interacción para validar

Ejecutar la misma sesión de tres instrumentos y una toma vocal con cámara. Contar clics o activaciones de teclado desde una pista ya seleccionada. Contar por separado cambios de espacio principal, acciones del editor nativo y confirmaciones destructivas. Medir con Browser y Mezclador plegados y desplegados. Los objetivos son de diseño y todavía no se han medido en una interfaz implementada.

| Acción | Objetivo en el diseño | Cambios de espacio objetivo |
| --- | --- | ---: |
| Ensayar con dos compases | Elegir la opción y pulsar Play | 0 |
| Abrir el efecto de un canal | Seleccionar el canal y abrir el insert | 0 |
| Añadir VSTi a la pista | Buscar y arrastrar desde Browser | 0 |
| Regrabar la toma seleccionada | Verificar fuente y accionar Grabar aquí | 0 |
| Escuchar, recortar y ajustar mezcla | Play, elegir región y ajustar fader en el dock | 0 |

Verificar que plegar paneles suspende sus mediciones y que arrastrar divisores no cambia el reloj, la selección ni el ruteo. Antes de sustituir una acción, validar su acceso por teclado y conservar la ruta actual como entrada alternativa a las operaciones especializadas.
