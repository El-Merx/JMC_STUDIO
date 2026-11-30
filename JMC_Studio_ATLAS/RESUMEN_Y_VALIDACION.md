# ATLAS Beta 02.2 · Identidad visual

Versión 2.0.0-atlas.1-p4.5.2. Base Beta 02.1.
Se utiliza el diseño original entregado por el usuario, con recorte, separación del fondo y escalado para crear los recursos. No se redibuja el monograma.
- Icono de aplicación, ventana Electron, accesos directos y registro de Windows: desktop/JMC.ico (16, 24, 32, 48, 64, 128 y 256 px).
- Encabezado y favicon: public/jmc-icon.png. Inicio: public/jmc-brand.webp. Recursos SVG heredados actualizados.
- Marca de agua opcional: public/jmc-watermark.png; compositor común de vista previa y render preciso/nativo. Ancho del 14% del lado menor, altura proporcional; esquina superior derecha original; sin modificar la opción de activar/desactivar.
- El actualizador avisa a Explorer del cambio del icono. Windows puede mostrar el icono anterior hasta actualizar su caché o cerrar sesión.
- 65 pruebas de lógica, 17 de servidor/FFmpeg y tres comprobaciones de geometría y visibilidad de marca de agua con un contexto Canvas simulado aprobadas. 63 archivos TS/TSX transpilados sin errores de sintaxis. No se ejecutó compilación TypeScript integral ni PowerShell en este entorno. El actualizador exige ambas compilaciones y las pruebas habituales.
- Audio, captura, sincronización, edición y procesamiento de exportación intactos; solo cambia el dibujo de la marca de agua.

---

# Beta 02.1 · Ajuste visual

Base Beta 02 (2.0.0-atlas.1-p4.5). Corrección 2.0.0-atlas.1-p4.5.1.
- Mezcla: se retira el ajuste de ancho general y los tiradores individuales. Ancho fijo de 148 px (igual a la captura del usuario). Conserva barra horizontal superior, flechas, Shift+rueda y máster.
- Edición > Video: deja de montarse la franja de clips de video. Se retira su fila del grid y se asigna el espacio completo al monitor/inspector. Mantiene aspecto, selección directa, inspector, pantalla completa y transporte. Audio y Sincronización mantienen sus líneas de tiempo.
- No se cambia formato de proyecto, grabación, mezcla DSP, cortes, sincronización ni exportación.
- Validación: 65 pruebas de lógica y 17 de servidor/FFmpeg aprobadas; 63 TS/TSX transpilados sin diagnóstico de sintaxis. No se ejecutó la compilación integral ni PowerShell por las limitaciones del entorno. El actualizador exige pruebas, TypeScript y dos builds reproducibles. Los logs MIDI son históricos de Beta 02, no una prueba nueva.

---

# JMC Studio ATLAS · Beta 02
Versión 2.0.0-atlas.1-p4.5 · 27 de noviembre de 2026

Base: Beta 01 / Native Render Consolidated, 2.0.0-atlas.1-p4.4. Se verificó el inventario de origen.

## Cambios
- Grabación: precarga de los videos grabados mediante el navegador, corrección de deriva menos agresiva durante el buffering, y actualización de visibilidad de clips por cambio de estado en lugar de cada tick del cursor. No se cambia el reloj maestro. No se crea un caché duplicado de video en RAM.
- Mezcla: control horizontal arriba, flechas de canal, sincronización con el desplazamiento real y ajuste al redimensionar. El máster y las herramientas anteriores permanecen.
- Edición: Seleccionar y arrastrar un clip dentro de su propia pista. Shift reduce el desplazamiento al 10 %. Propiedades del clip: posición relativa a la pista en segundos (paso de 1 ms). Se conserva el intervalo de origen, el desplazamiento A/V global y los fundidos; se recalcula el PCM sin modificar los originales. Los clips de cámara se mueven junto con su imagen. Las guías de audio no arrastran cámaras ni cambian el mapa de tempo. Se rechazan solapamientos y posiciones fuera de los límites de 600 segundos por pista o 256 MiB PCM editado. No hay transferencia entre pistas ni superposición multicapa. Los cambios requieren pausa o detener el transporte. Deshacer/rehacer disponible. El exportador anterior y Native Render comparten la misma posición temporal; FFmpeg reutiliza un archivo de fuente por cámara y decodifica sus regiones desplazadas por separado, sin recargar el blob en cada segmento.
- Exportación: omite cuadros sin video válido o sin regiones conservadas de forma predeterminada. No elimina el audio, no cambia mute/solo ni borra pistas. No es detección semántica de silencio. El usuario puede mantener los espacios vacíos. Arrastrar un cuadro sobre otro intercambia su posición; también se pueden seleccionar dos cuadros con clic o teclado. En modo protagonista se actualiza el protagonista si se intercambia. Orden persistente con los ajustes de exportación, compartido por la vista previa, FFmpeg y WebCodecs. No es posicionamiento libre de coordenadas fuera de la cuadrícula.

## Validación
65 pruebas de lógica, 17 de servidor/FFmpeg y 14 MIDI aprobadas. 63 archivos TS/TSX transpilados sin diagnósticos de sintaxis. Pruebas de movimiento, origen PCM, deshacer, límites, coordenadas de origen de video, orden de composición y reutilización real de archivos con FFmpeg. Los tests antiguos de cuadrícula original conservan los espacios si se desactiva la opción y el fixture de toma simulada especifica duración válida. src/audio y src/hooks idénticos a Beta 01. No se ejecutó TypeScript completo ni Vite real por falta de Vite 8.3.8 en caché; el actualizador exige ambos, las pruebas de Node y dos compilaciones idénticas antes de sustituir el programa. No se ejecutó PowerShell ni se midió fluidez visual en Windows. Los tiempos de render pueden variar con clips desplazados.

## Compatibilidad
La Beta 02 abre sesiones anteriores. Guarda copias de los proyectos antes de editar; Beta 01 no interpreta las nuevas posiciones de los clips si se vuelve a esa versión. Revertir restaura el programa, no convierte proyectos nuevos. Los proyectos y modelos no están incluidos en este ZIP.
