/** A file's path (relative to the run dir) and its current contents. */
export interface IFileView {
  path: string;
  content: string;
}

export interface IScanGlobOptions {
  cwd: string;
  /** True for a directory NAME that must not be entered. */
  prune?: (name: string) => boolean;
}
