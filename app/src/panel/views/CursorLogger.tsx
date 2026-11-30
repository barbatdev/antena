import type { FocusEvent, KeyboardEvent } from 'react';
import { PageHead } from '../../lib/layout';
import { live, useLive } from '../../lib/live';
import { LazyInput, Panel, Switch } from '../../lib/ui';

export function CursorLogger() {
  const settings = useLive(s => s.config.program?.cursorLogger);
  const status = useLive(s => s.status.cursorLogger);
  const folder = settings?.folder ?? '';
  const commitFolder = (value: string) => {
    if (value !== folder) live.patchConfig({ program: { cursorLogger: { folder: value } } });
  };
  return <>
    <PageHead crumb="Ajustes" title="Registro de cursor" desc="Guarda un registro local para los zooms de Montaje." />
    <div className="lv-page">
      <Panel title="Opciones del registro">
        <Switch checked={!!settings?.enabled} onChange={enabled => live.patchConfig({ program: { cursorLogger: { enabled } } })}>Registrar el cursor durante el directo</Switch>
        <label>Carpeta del registro (opcional)
          {/* LazyInput keeps the draft while typing. Only blur (including Enter) sends it to the config. */}
          <LazyInput value={folder} placeholder={'%USERPROFILE%\\Videos\\cursor'} className="mono" spellCheck={false}
            onCommit={() => {}} onBlurCapture={(e: FocusEvent<HTMLInputElement>) => commitFolder(e.currentTarget.value)}
            onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.blur();
              }
            }} />
        </label>
        <p className="hint">Con Montaje, usa la carpeta acordada <code>{'E:\\Videos\\directos\\_cursor'}</code>.</p>
        <button type="button" className="eg-btn eg-btn--ghost eg-btn--sm" disabled={!folder} onClick={() => commitFolder('')}>Usar la carpeta predeterminada</button>
        {status && <p className="hint" role="status">Registrador: {status.state}{status.file && <> · <code>{status.file}</code></>}</p>}
        {status?.state === 'no disponible en este sistema' &&
          <p className="hint">El registrador solo funciona en Windows. Puedes guardar estos ajustes, pero no se registrará el cursor en este sistema.</p>}
      </Panel>
      <Panel title="Cómo funciona">
        <p className="hint">Registra la posición del cursor y los clics. No captura la pantalla ni registra teclas: de Ctrl+Alt+M solo guarda el instante de la marca.</p>
        <p className="hint">Si lo activas, queda listo en segundo plano mientras Antena está abierta. Al pulsar «Iniciar directo», empieza a registrar cuando se confirma la emisión. Pone una marca cuando Meld confirma la grabación y cierra el archivo al pulsar «Terminar».</p>
        <p className="hint">Más información en <code>docs/cursor-logger.md</code>.</p>
      </Panel>
    </div>
  </>;
}
