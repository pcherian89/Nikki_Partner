/** "Edit" from Home: Everything opens with that task's editor open. */
let pending: string | null = null;
export const requestEdit = (taskId: string) => {
  pending = taskId;
};
/** True once, for the task that was asked for. */
export const takeEdit = (taskId: string) => {
  if (pending !== taskId) return false;
  pending = null;
  return true;
};
