'use strict';

const { runToolSession } = require('./tool-session.cjs');
const { openWorkspace } = require('./office/workspace.cjs');
const { collectSkills } = require('./office/skills.cjs');
const { connectOffice } = require('./office/mcp.cjs');
const { OFFICE_SYSTEM } = require('./harness-policy.cjs');
const { needsOfficePlan, prepareOfficePlan } = require('./office-plan.cjs');

function runOffice({ directory, identity, includeSubdirectories = false, files, materialCount = files?.length ?? 0,
  request, fetcher, signal, report, artifact, preserveHistory, research, personal, allowedTools, importedSkills = [] }) {
  const preference = personal ? '用户偏好，仅在符合当前工具和权限时使用：' + JSON.stringify(personal) : '';
  const directoryScope = includeSubdirectories ?
    '本轮授权读取所选目录及其普通子目录。若用户给出所选目录下的具体路径，先用 office_list_files 的 subdirectory（目录内相对路径）聚焦；传递读取工具返回的相对文件路径，而非绝对路径。truncated 表示扫描不完整，不可据此认定后续文件不存在。' :
    '本轮仅授权读取所选目录第一层。若材料在子目录，应提示用户重选目录或重新执行并勾选“包括子目录（只读）”，不能把第一层为空说成指定路径为空。';
  const system = [OFFICE_SYSTEM, directoryScope, research, preference].filter(Boolean).join('\n\n');
  const planned = needsOfficePlan(request.body.messages.at(-1).content, materialCount);
  return runToolSession({
    id: 'office', title: '办公任务', modelId: 'workspace-model', system, inputTypes: ['text'],
    request, fetcher, signal, preserveHistory, timeout: 360000, timeoutMessage: '办公任务已超时，请查看已生成的文件', maxCalls: 60, officeBudget: true,
    async createTools(lifetime) {
      const workspace = await openWorkspace(directory, lifetime, identity, { includeSubdirectories });
      const skills = (await collectSkills()).filter(skill => allowedTools?.[skill.id] !== false).concat(importedSkills);
      const mcp = await connectOffice({ workspace, signal: lifetime, artifact, report, allowedTools });
      const scope = { ...mcp, skills, report };
      if (!planned) return scope;
      return { ...scope,
        preparePlan: (history, budgetFetch) => prepareOfficePlan({ request, fetcher: budgetFetch, signal: lifetime,
          report, history, materialCount, hasResearch: !!research }),
        async verify({ prompt, readAnswer, answer, canPrompt }) {
          const pending = mcp.unreviewedFiles();
          if (!pending.length) return answer;
          if (canPrompt) {
            mcp.beginReview();
            report?.('正在复读已保存的成品');
            try {
              await prompt('办公工具已保存以下成品，仍需复读核对：' + JSON.stringify(pending) +
                '。用读取工具打开成品的相关段落或单元格，核对本轮验收清单，保留已完成的交付和出处。' +
                '本轮仅验收。依据工具结果说明通过的核对事项，以及待重算、待修正或未能核对的内容。');
              answer = await readAnswer();
            } catch {
              lifetime.throwIfAborted();
              report?.('自动验收未形成补充答复');
            }
          }
          const remaining = mcp.unreviewedFiles();
          return remaining.length ? answer + '\n\n以下已保存的成品仍待复读核对：' + remaining.join('、') + '。' : answer;
        },
      };
    },
  });
}

module.exports = { runOffice, collectSkills };
