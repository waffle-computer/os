import type { FilesModel, FilesState } from './model'

export interface NavigationProps {
  state: FilesState
  model: FilesModel
}

export interface LocationProps {
  state: FilesState
  openPath(path: string): void
}
