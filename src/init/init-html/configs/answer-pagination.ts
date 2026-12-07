import { ICommonContent } from "../types";

/** 回答分页设置项 */
export const ANSWER_PAGINATION: ICommonContent[][] = [
  [
    {
      label: "回答列表分页模式",
      value: "answerPagination",
      needFetch: true,
      // 滚动到底部不再无限加载，点击翻页时才从 feeds 接口取数据；开启时回答页高性能模式自动失效
      tooltip: "仅问题页生效。开启后回答以分页形式展示。",
    },
    { label: "切换页面后回到回答列表顶部", value: "answerPaginationScrollTop" },
  ],
];
