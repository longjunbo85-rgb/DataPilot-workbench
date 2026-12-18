/** Memory only. Never put file bytes, filenames, or source paths into router history/storage. */
let pending: { ticket: string; projectId: string; file: File } | null = null;
export function singleFileError(file: Pick<File, 'name'|'size'>): string | null {
  if (!/\.(csv|xlsx)$/i.test(file.name)) return '请选择 CSV 或 XLSX 文件，不能按扩展名猜其他格式。';
  if (file.size === 0) return '这个文件是空的。请选择含表头的数据文件。';
  if (file.size > 10*1024*1024) return '这个文件超过单文件 10 MiB 的暂存上限。没有上传。';
  return null;
}
export function prepareSingleFile(projectId: string, file: File): {pathname:string;state:{singleFileTicket:string}} {
  if (!projectId || singleFileError(file)) throw new Error('文件或目标项目不可用');
  const ticket = crypto.randomUUID();
  pending={ticket, projectId, file};
  return {pathname:'/projects/'+encodeURIComponent(projectId)+'/assets/import', state:{singleFileTicket:ticket}};
}
export function readSingleFile(projectId: string|null, ticket: unknown): File | null {
  return pending && pending.projectId===projectId && typeof ticket==='string' && pending.ticket===ticket ? pending.file : null;
}
export function forgetSingleFile(projectId: string, ticket: unknown): void {
  if(pending?.projectId===projectId && pending.ticket===ticket) pending=null;
}
export function expireFileOnNavigation(pathname:string): void {
  if(pending && pathname!=='/projects/'+encodeURIComponent(pending.projectId)+'/assets/import') pending=null;
}
