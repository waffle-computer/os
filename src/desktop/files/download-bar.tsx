import { Show } from 'solid-js'
import type { useDownload } from './use-download'

export function DownloadBar(props: { download: ReturnType<typeof useDownload> }) {
  return (
    <Show when={props.download.state()}>
      {(item) => (
        <div class='wf-download'>
          <Show when={item().error}>{(message) => <span role='alert'>{message()}</span>}</Show>
          <Show when={item().ready}>
            {(ready) => (
              <div>
                <a href={ready().url} download={item().name}>
                  Save <bdi>{item().name}</bdi>
                </a>
                <span>Keep this window open until the download finishes.</span>
              </div>
            )}
          </Show>
          <Show when={!item().ready && !item().error}>
            <span role='status'>
              Preparing <bdi>{item().name}</bdi> · {item().bytes.toLocaleString()} bytes
            </span>
          </Show>
          <button onClick={() => props.download.dismiss()}>
            {item().ready || item().error ? 'Dismiss' : 'Cancel'}
          </button>
        </div>
      )}
    </Show>
  )
}
