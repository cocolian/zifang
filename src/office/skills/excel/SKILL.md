---
name: excel
description: 查看或创建 Excel 工作簿，按工作表和单元格更新数值并另存可编辑副本。
---

先读工作表和小范围，核对表头、单位、目标地址与已有公式。金额用数值录入，带前导零的编号用文本。文本以等号开头时仍按文本保存。

已有工作簿用 office_edit_excel 写入用户指定的输入单元格，公式保留。读回副本核对目标单元格。读回结果中 calculationPending 为 true 或公式 cached 为 false 时，公式结果仍待重算。若用户需要即时合计，依据读回的输入与公式核算并注明。Excel 打开时按工作簿设置重算。新表可用 office_create_excel，第一行放列名。
