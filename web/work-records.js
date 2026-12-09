import { button, el } from './workspace-ui.js';

export function localRecordDeleteAction({ account, jobs, api, action, status, reload }) {
  if (!jobs.length) return null;
  const ids = jobs.filter(job => job.deletable).map(job => job.submissionId);
  const controls = el('div', undefined, 'actions');
  const remove = button('一键删除本机记录', () => {
    if (!window.confirm(`删除当前筛选中的 ${ids.length} 条本机任务记录？抖音作品和正在排期的任务会保留。`)) return;
    void action(controls, status, async () => {
      const { removed, skipped } = await api('/api/douyin/jobs/delete', { account, submissionIds: ids });
      await reload();
      return { message: `已删除 ${removed} 条本机记录。${skipped ? `跳过 ${skipped} 条已变化或受保护的记录。` : ''}` };
    });
  }, 'danger');
  remove.disabled = !ids.length;
  controls.append(remove);
  return controls;
}
