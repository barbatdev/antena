// Entrevista › Capa: controls, CSS and help for the fullscreen interview widget.
import { InterviewPad } from '../../lib/InterviewControls';
import { useLive } from '../../lib/live';
import { patchWidgets } from '../../lib/patch';
import { codeTab } from '../../lib/ui';

export function InterviewSettings() {
  const css = useLive(s => s.config.widgets.interview?.css ?? '');
  return <>
    <h3 className="hint mt">Controles en directo</h3>
    <InterviewPad cls={{ btn: 'eg-btn eg-btn--secondary eg-btn--sm', primary: 'eg-btn eg-btn--primary eg-btn--sm', muted: 'hint', row: 'row tight', note: 'hint', title: 'hint' }} />
    <p className="hint">Muestra en pantalla completa el ítem activo de la entrevista activa: la pregunta, su imagen, vídeo local, vídeo de YouTube o tarjeta de post, y la fuente cuando hay media. Solo se ve un ítem aprobado; sin ítem activo, el widget queda vacío y la escena se transparenta.</p>
    <ul className="hint">
      <li>Las notas privadas del presentador nunca salen en pantalla.</li>
      <li>Las imágenes y los vídeos que no son 16:9 se ven enteros, sobre una copia desenfocada.</li>
      <li>En YouTube la tarjeta de la pregunta se retira a los 8 segundos para no tapar los controles del reproductor.</li>
      <li>El avance («3 / 12») no sale en pantalla: se ve en el panel, el dock y el prompter.</li>
    </ul>
    <label>CSS personalizado<textarea className="code" spellCheck={false} value={css} onKeyDown={codeTab}
      placeholder=".q { outline: 3px solid white; }" onChange={e => patchWidgets({ interview: { css: e.target.value } })} /></label>
    <p className="css-help">Clases: <code>.root</code> <code>.q</code> <code>.q .text</code> <code>.post</code> <code>.src</code> <code>.scrim</code> <code>.full::after</code></p>
    <p className="hint mt">Parámetros: <code>?demo</code> (datos de ejemplo de todos los tipos) · <code>?demo&amp;item=3</code> (fija uno) · <code>?tuckMs=8000</code> (milisegundos que dura la tarjeta con YouTube).</p>
  </>;
}
