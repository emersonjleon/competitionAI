# Asistente IA de competencia (estilo IOAI)

Página web con una IA básica que replica la que se usa en IOAI / GAITE: **una sola pregunta por conversación**, sin memoria entre preguntas, con **Gemma 4** a través de la API de Gemini y un límite de salida de **1000 o 2000 tokens**.

El servidor no tiene dependencias: solo Node.js 20 o superior. Las respuestas se muestran en Markdown con fórmulas LaTeX usando [marked](https://github.com/markedjs/marked), [DOMPurify](https://github.com/cure53/DOMPurify) y [KaTeX](https://katex.org), copiadas en `public/vendor` con sus licencias.

Cada usuario puede descargar su conversación como archivo `.md` con el botón "Guardar conversación".

## Modos

- **Entrenamiento**: cada estudiante elige el modelo (Gemma 4 31B o Gemma 4 26B A4B) y el límite de salida (1000 o 2000 tokens).
- **Prueba**: el administrador fija modelo y límite en `/admin`, y quedan iguales para todos. El servidor ignora lo que envíe el navegador, así que no se puede saltar desde el cliente.

El cambio se hace en `https://<tu-app>/admin` con la contraseña `ADMIN_PASSWORD` y aplica de inmediato.

Referencia: en IOAI 2026 el concurso individual usó Gemma 3 27B con 1000 tokens de salida, y GAITE usó Gemma 4 con 2000. La API de Gemini hoy solo ofrece Gemma 4 (`gemma-4-31b-it` y `gemma-4-26b-a4b-it`), por eso ambos modos usan Gemma 4. El "pensamiento" del modelo está desactivado para que todo el presupuesto de salida sea respuesta.

## Ejecutar localmente

```bash
GEMINI_API_KEY=tu_clave ADMIN_PASSWORD=algo node server.js
# abre http://localhost:3000
```

## Desplegar en Railway (plan Hobby)

1. Crea una clave en [Google AI Studio](https://aistudio.google.com/apikey).
2. En Railway: **New Project → Deploy from GitHub repo** y elige este repositorio. Railway detecta Node y usa `npm start`.
3. En **Variables** agrega al menos `GEMINI_API_KEY` y `ADMIN_PASSWORD`. Opcionales: `APP_PASSWORD` (contraseña para estudiantes), `APP_MODE`, `DEFAULT_MODEL`, `DEFAULT_MAX_OUTPUT`, `SYSTEM_PROMPT` (ver `.env.example`).
4. En **Settings → Networking** pulsa **Generate Domain** para obtener la URL pública.
5. Para que el modo elegido en `/admin` sobreviva a reinicios y redeploys, agrega un **Volume** montado en `/app/data`. Sin volumen, al reiniciar vuelve a los valores de `APP_MODE`, `DEFAULT_MODEL` y `DEFAULT_MAX_OUTPUT`.

## Límite de tokens

En `/admin` eliges cómo se cuenta el límite de 1000 o 2000 tokens:

- **Solo la respuesta** (por defecto): como dice el reglamento de IOAI 2026, el límite es de tokens de salida por consulta.
- **Pregunta + respuesta juntas**: como la réplica de IOAI en SprawdzAI (1000 tokens por conversación). La respuesta recibe lo que sobre después de la pregunta.

También puedes fijar un **tope de tokens de la pregunta** (0 = sin tope). Los tokens se cuentan con `countTokens` de la API de Gemini; si esa llamada falla, se estima con unos 3 caracteres por token.

## Límites y capacidad

Se ajustan en `/admin` y aplican en ambos modos:

- **Preguntas por minuto por usuario** (1 por defecto). Se cuenta por navegador, no por IP, porque un salón suele compartir la misma IP.
- **Preguntas por minuto en total** (15 por defecto). Las preguntas que no caben esperan en una **fila** en orden de llegada y salen apenas se libera un cupo; el estudiante ve su posición y el tiempo estimado. Así nadie recibe un error de cuota de Google y todos obtienen respuesta.
- **Máximo en fila** (200 por defecto). Cada usuario puede tener una sola pregunta en la fila.
- **Bloqueo** (5 min por defecto). Quien intenta preguntar por encima de su límite 3 veces en 10 minutos queda bloqueado ese tiempo. En `/admin` se ve el estado en vivo y hay un botón para desbloquear a todos.
- Tope de seguridad de `IP_LIMIT_PER_MIN` por IP (120 por defecto) y `MAX_INPUT_CHARS` caracteres por pregunta (20000).
- `APP_PASSWORD` opcional para que solo tus estudiantes puedan usarla.

La cuota de Gemma en la API de Gemini es **por proyecto y por modelo**. En el plan gratuito se reportan unos 15 RPM y 1500 RPD por modelo (algunas fuentes dicen 30 RPM y 14 400 RPD); revisa el valor real de tu proyecto en AI Studio y pon ese número como límite total. Con 1 pregunta por minuto por usuario, el número de usuarios simultáneos es aproximadamente igual al límite total por minuto. El servidor de Railway no es el cuello de botella: solo reenvía texto.
