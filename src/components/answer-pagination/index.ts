import { dom, domA, domC, fnAppendStyle, fnLog, myStorage } from '../../tools';

const CLASS_PAGINATION_HIDDEN = 'ctz-pagination-hidden';
const ID_PAGINATION_BAR = 'CTZ_ANSWER_PAGINATION_BAR';
const ID_STYLE_PAGINATION = 'CTZ_STYLE_ANSWER_PAGINATION';
/** 回答列表选择器，与 listen-answer 保持一致 */
const ANSWER_ITEM_SELECTOR = '.AnswersNavWrapper .List-item';
/** 规则屏蔽（过滤/黑名单）添加的类名，切片时视为无效项跳过 */
const CLASS_RULE_HIDDEN = 'ctz-hidden-item';
/** 程序化触底后等待新回答到达的最长时间 */
const WAIT_GROWTH_TIMES = 15;
const WAIT_GROWTH_INTERVAL = 200;
/** 触底停留时长，等待知乎发起 feeds 请求 */
const SCROLL_BOTTOM_STAY = 400;
/** 等待新回答的绝对上限（连续请求较多页时耗时较长） */
const WAIT_GROWTH_MAX_MS = 60000;
/** 单次 feeds 请求 limit 上限（与知乎++使用值一致） */
const FEEDS_LIMIT_MAX = 20;
/** 单次翻页最多连续请求 feeds 的次数 */
const FEEDS_REPEAT_MAX = 30;

type TFetch = (input: any, init?: RequestInit) => Promise<Response>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 解析 feeds 请求 URL 中的 order、offset、limit */
const parseFeedsUrl = (
  url: string,
): { order: string; offset: number; limit: number } => {
  const result = { order: 'default', offset: 0, limit: 0 };
  try {
    const u = new URL(url, location.origin);
    result.order = u.searchParams.get('order') || 'default';
    result.offset = Number(u.searchParams.get('offset') || 0) || 0;
    result.limit = Number(u.searchParams.get('limit') || 0) || 0;
  } catch {}
  return result;
};

/** 转为同源相对地址（paging.next 可能是 http 绝对地址），可同时修改查询参数 */
const toRelativeUrl = (
  url: string,
  query: Record<string, string> = {},
): string => {
  try {
    const u = new URL(url, location.origin);
    Object.keys(query).forEach((key) => u.searchParams.set(key, query[key]));
    return u.pathname + u.search;
  } catch {
    return url;
  }
};

/** 替换请求地址，原请求是 Request 对象时保留其 headers/signal 等信息 */
const buildInput = (input: any, url: string): any =>
  input instanceof Request ? new Request(url, input) : url;

/** 用合并后的数据构造响应，保留原响应的 url 供拦截器匹配 */
const buildMergedResponse = (origin: Response, body: any): Response => {
  const headers = new Headers(origin.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  const res = new Response(JSON.stringify(body), {
    status: origin.status,
    statusText: origin.statusText,
    headers,
  });
  Object.defineProperty(res, 'url', { value: origin.url });
  return res;
};

const PAGINATION_CSS = [
  `#${ID_PAGINATION_BAR}{display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:8px;padding:12px 0;margin-top:16px;font-size:12px;}`,
  `#${ID_PAGINATION_BAR} .ctz-pagination-btn{cursor:pointer;border:1px solid #dcdcdc;background:#ffffff;color:#646464;border-radius:4px;padding:4px 10px;font-size:12px;line-height:1.4;}`,
  `#${ID_PAGINATION_BAR} .ctz-pagination-btn:hover{border-color:#62a8d1;color:#62a8d1;}`,
  `#${ID_PAGINATION_BAR} .ctz-pagination-btn[disabled]{cursor:not-allowed;opacity:.5;}`,
  `#${ID_PAGINATION_BAR} .ctz-pagination-info{color:#646464;}`,
  `#${ID_PAGINATION_BAR} .ctz-pagination-status{color:#00bfa5;}`,
  `#${ID_PAGINATION_BAR} .ctz-pagination-input{width:56px;border:1px solid #dcdcdc;border-radius:4px;padding:4px 6px;font-size:12px;}`,
  `.${CLASS_PAGINATION_HIDDEN}{display:none!important;}`,
].join('');

/** 回答页分页管理器：拦截缓存 + 原生渲染切片 + 程序化预取 */
export const myAnswerPagination = {
  pageSize: 20,
  currentPage: 1,
  scrollTopAfterChange: true,
  /** feeds 接口返回的结束标志 */
  isEnd: false,
  /** 本地判定已无法加载更多（触底后无新增） */
  localEnd: false,
  /** 上一次 feeds 的「问题+排序」标识，用于感知排序切换 */
  feedsKey: '',
  /** 上次快照的有效回答数量，用于感知知乎重置列表 */
  lastCount: 0,
  /** 预取进行中 */
  loading: false,
  /** 分页功能当前处于激活状态（避免关闭后重复全文档查询） */
  active: false,
  /** 被挂起的知乎原生 feeds 请求（响应已预取在内存中，翻页时放行） */
  heldResolvers: [] as Array<() => void>,
  /** 正在进行的 feeds 请求数量（不含挂起中的） */
  inflight: 0,
  /** 修改 limit 参数是否可用（null 未知），签名校验不通过时为 false */
  limitRewritable: null as boolean | null,
  /** 按 paging.next 连续请求是否可用（null 未知） */
  chainable: null as boolean | null,

  /** 当前页所需的有效回答数量 */
  neededCount: function (): number {
    return this.currentPage * this.pageSize;
  },

  /**
   * fetch 拦截调用：接管问题页 feeds 请求
   * - 数据不足：按「页码 × 每页条数 - 已加载数」计算 limit，不够则按 paging.next 连续请求并合并
   * - 数据已足：预取进内存并挂起，阻断滚动无限加载，翻页时再放行
   */
  fetchFeeds: async function (
    doFetch: TFetch,
    input: any,
    url: string,
    opt?: RequestInit,
  ): Promise<Response> {
    const config = await myStorage.getConfig();
    if (!config.answerPagination || !location.pathname.includes('/question/'))
      return doFetch(input, opt);
    this.pageSize = +(config.answerPaginationSize || 20) || 20;

    const { order, offset } = parseFeedsUrl(url);
    const key = `${location.pathname}::${order}`;
    // 排序切换或从头重拉：知乎将重置列表，已加载数视为 0
    const isReset =
      (!!this.feedsKey && key !== this.feedsKey) ||
      (offset === 0 && this.lastCount > this.pageSize);
    if (isReset) this.resetState();
    this.feedsKey = key;
    const count = isReset ? 0 : this.getItems().length;

    if (count >= this.neededCount()) {
      if (!this.active) return doFetch(input, opt);
      const prefetched = doFetch(input, opt);
      prefetched.catch(() => {});
      await this.holdFeeds();
      return this.fetchUntil(
        doFetch,
        input,
        url,
        opt,
        this.neededCount() - this.getItems().length,
        prefetched,
      );
    }
    return this.fetchUntil(
      doFetch,
      input,
      url,
      opt,
      this.neededCount() - count,
    );
  },

  /** 获取至少 need 条数据：首次请求按需修改 limit，不足时按 paging.next 连续请求并合并成一个响应 */
  fetchUntil: async function (
    doFetch: TFetch,
    input: any,
    url: string,
    opt: RequestInit | undefined,
    need: number,
    firstPromise?: Promise<Response>,
  ): Promise<Response> {
    this.inflight++;
    try {
      const first = firstPromise
        ? await firstPromise
        : await this.fetchWithLimit(doFetch, input, url, opt, need);
      if (need <= 0 || !first.ok || this.chainable === false) return first;
      let body: any;
      try {
        body = await first.clone().json();
      } catch {
        return first;
      }
      if (!body || !Array.isArray(body.data) || !body.paging) return first;

      const data: any[] = [...body.data];
      let paging = body.paging;
      let times = 0;
      while (
        data.length < need &&
        paging &&
        !paging.is_end &&
        paging.next &&
        times < FEEDS_REPEAT_MAX
      ) {
        times++;
        const nextUrl = this.limitRewritable
          ? toRelativeUrl(paging.next, {
              limit: String(Math.min(need - data.length, FEEDS_LIMIT_MAX)),
            })
          : toRelativeUrl(paging.next);
        try {
          const res = await doFetch(buildInput(input, nextUrl), opt);
          const json = res.ok ? await res.json() : null;
          if (!json || !Array.isArray(json.data)) {
            this.chainable = false;
            fnLog('回答分页：feeds 连续请求失败，剩余数据改由知乎原生加载补足');
            break;
          }
          this.chainable = true;
          data.push(...json.data);
          paging = json.paging;
          if (!json.data.length) break;
        } catch {
          break;
        }
      }
      if (data.length === body.data.length) return first;
      fnLog(
        `回答分页：连续请求 feeds ${times + 1} 次，合并得到 ${data.length} 条（需要 ${need} 条）`,
      );
      return buildMergedResponse(first, { ...body, data, paging });
    } finally {
      this.inflight--;
    }
  },

  /** 按需要的数量改写 limit 发起请求；接口不接受（如签名校验失败）时回退为原始请求 */
  fetchWithLimit: async function (
    doFetch: TFetch,
    input: any,
    url: string,
    opt: RequestInit | undefined,
    need: number,
  ): Promise<Response> {
    const limit = Math.min(Math.max(need, 1), FEEDS_LIMIT_MAX);
    if (
      need <= 0 ||
      this.limitRewritable === false ||
      parseFeedsUrl(url).limit === limit
    )
      return doFetch(input, opt);
    try {
      const res = await doFetch(
        buildInput(input, toRelativeUrl(url, { limit: String(limit) })),
        opt,
      );
      if (res.ok) {
        this.limitRewritable = true;
        return res;
      }
    } catch (e) {
      if (e && (e as Error).name === 'AbortError') throw e;
    }
    this.limitRewritable = false;
    fnLog('回答分页：feeds 接口不接受修改 limit，改为连续请求补足数据');
    return doFetch(input, opt);
  },

  /** 挂起请求，直到翻页需要数据时 releaseHeld */
  holdFeeds: function (): Promise<void> {
    return new Promise((resolve) => {
      this.heldResolvers.push(resolve);
    });
  },

  /** 放行所有挂起的请求，返回是否有请求被放行 */
  releaseHeld: function (): boolean {
    const list = this.heldResolvers;
    this.heldResolvers = [];
    list.forEach((resolve: () => void) => resolve());
    return list.length > 0;
  },

  /** 入口：随 resize 快任务调用（与 myListenAnswer.init 同节奏） */
  init: async function () {
    if (!location.pathname.includes('/question/')) return;
    const config = await myStorage.getConfig();
    if (!config.answerPagination) {
      if (this.active) this.destroy();
      return;
    }
    this.active = true;
    this.pageSize = +(config.answerPaginationSize || 20) || 20;
    this.scrollTopAfterChange = config.answerPaginationScrollTop !== false;
    this.update();
  },

  /** feeds 响应到达（fetch 拦截旁路调用）：记录结束标志、感知排序切换 */
  onFeedsResponse: function (r: any, url: string) {
    const { order, offset } = parseFeedsUrl(url);
    const key = `${location.pathname}::${order}`;
    if (this.feedsKey && key !== this.feedsKey) {
      // 排序方式切换，知乎将重置回答列表，分页状态需重新初始化
      this.resetState();
    } else if (offset === 0 && this.lastCount > this.pageSize) {
      // 相同排序但知乎从头重新拉取（排序切换或刷新），同样重置
      this.resetState();
    }
    this.feedsKey = key;
    const paging = r && r.paging;
    if (paging && typeof paging.is_end === 'boolean') {
      this.isEnd = paging.is_end;
      if (paging.is_end) this.localEnd = true;
    }
  },

  /** 路由变化（切换问题）时由 changeHistory 调用 */
  reset: function () {
    this.resetState(true);
    this.restore();
  },

  /** 配置变更后重新初始化 */
  restart: function () {
    this.resetState(true);
    this.restore();
    this.init();
  },

  /** 清空分页状态（是否同时清空 feeds 标识） */
  resetState: function (clearKey = false) {
    this.currentPage = 1;
    this.isEnd = false;
    this.localEnd = false;
    this.lastCount = 0;
    if (clearKey) this.feedsKey = '';
    this.releaseHeld();
  },

  /** 关闭功能或重置时：移除分页栏，恢复全部回答显示与原生无限滚动 */
  restore: function () {
    this.releaseHeld();
    domA(`.${CLASS_PAGINATION_HIDDEN}`).forEach((item: HTMLElement) =>
      item.classList.remove(CLASS_PAGINATION_HIDDEN),
    );
    const bar = document.getElementById(ID_PAGINATION_BAR);
    bar && bar.remove();
    this.active = false;
  },

  destroy: function () {
    this.resetState(true);
    this.restore();
  },

  /** 当前有效回答列表（跳过被规则屏蔽的项） */
  getItems: function (): HTMLElement[] {
    return Array.from(domA(ANSWER_ITEM_SELECTOR)).filter(
      (item: HTMLElement) => !item.classList.contains(CLASS_RULE_HIDDEN),
    );
  },

  /** 已加载内容折算的总页数（仅当到底后为真实末页） */
  totalPagesKnown: function (): number {
    return Math.max(1, Math.ceil(this.getItems().length / this.pageSize));
  },

  /** 核心：切片显示当前页 + 刷新分页栏 */
  update: function () {
    const items = this.getItems();
    const count = items.length;
    // 备用检测：知乎重置了列表（排序切换且未经过 feeds 拦截感知）时重新分页
    if (this.lastCount && count < this.lastCount && count <= this.pageSize) {
      this.resetState();
    }
    this.lastCount = count;

    const totalPages = Math.max(1, Math.ceil(count / this.pageSize));
    // 加载中不回退页码，避免翻页预取过程中被 resize 触发的 update 拉回上一页
    if (!this.loading && this.currentPage > totalPages)
      this.currentPage = totalPages;

    const start = (this.currentPage - 1) * this.pageSize;
    items.forEach((item: HTMLElement, index: number) => {
      const shouldHide = index < start || index >= start + this.pageSize;
      if (shouldHide !== item.classList.contains(CLASS_PAGINATION_HIDDEN)) {
        item.classList.toggle(CLASS_PAGINATION_HIDDEN, shouldHide);
      }
    });

    this.renderBar(totalPages, count);
  },

  /** 渲染/刷新分页栏（列表容器之后） */
  renderBar: function (totalPages: number, count: number) {
    const wrapper = dom('.AnswersNavWrapper');
    if (!wrapper || !wrapper.parentElement) return;
    let bar = document.getElementById(ID_PAGINATION_BAR);
    if (!bar) {
      fnAppendStyle(ID_STYLE_PAGINATION, PAGINATION_CSS);
      bar = createPaginationBar();
      wrapper.parentElement.appendChild(bar);
    }
    refreshBarState(bar, {
      page: this.currentPage,
      totalPages,
      count,
      loading: this.loading,
      end: this.isEnd || this.localEnd,
      pageSize: this.pageSize,
    });
  },

  /** 跳转到指定页（不足时程序化预取） */
  go: async function (page: number) {
    if (this.loading || page < 1) return;
    this.currentPage = page;
    await this.ensureLoaded(page * this.pageSize);
    this.update();
    if (this.scrollTopAfterChange) this.scrollToAnswerTop();
  },

  /** 确保已加载至少 needed 条有效回答 */
  ensureLoaded: async function (needed: number) {
    if (this.loading) return;
    let attempts = 0;
    while (
      this.getItems().length < needed &&
      !(this.isEnd || this.localEnd) &&
      attempts < 50
    ) {
      attempts++;
      this.loading = true;
      this.setBarLoading(true);
      const before = this.getItems().length;
      // 优先放行已预取在内存中的挂起请求，没有挂起请求时再程序化触底驱动知乎发起请求
      if (!this.releaseHeld()) await this.triggerNativeLoad();
      const grown = await this.waitForGrowth(before);
      this.loading = false;
      this.setBarLoading(false);
      if (!grown) {
        // 触底后无新增：可能已到末页，也可能请求失败，可通过「重试」再次尝试
        this.localEnd = true;
        fnLog('回答分页：触底后未加载到新回答，判定为已到末页或加载失败');
        break;
      }
    }
  },

  /** 重试：清除本地末页判定后重新预取当前页 */
  retry: async function () {
    this.localEnd = false;
    await this.go(this.currentPage);
  },

  /** 程序化触底驱动知乎原生 feeds 加载（仅在没有挂起请求时使用） */
  triggerNativeLoad: async function () {
    const el = document.scrollingElement as HTMLElement | null;
    if (!el) return;
    const prevY = window.scrollY;
    window.scrollTo(0, el.scrollHeight);
    await sleep(SCROLL_BOTTOM_STAY);
    window.scrollTo(0, prevY);
    await sleep(WAIT_GROWTH_INTERVAL);
  },

  /** 轮询等待新回答渲染；feeds 请求进行中时不计入空闲次数，避免连续请求耗时长被误判为末页 */
  waitForGrowth: async function (before: number) {
    const deadline = Date.now() + WAIT_GROWTH_MAX_MS;
    let idle = 0;
    while (idle < WAIT_GROWTH_TIMES && Date.now() < deadline) {
      await sleep(WAIT_GROWTH_INTERVAL);
      if (this.getItems().length > before) {
        // 等待本批次渲染完成，避免下一轮按半渲染数量重复请求
        await sleep(WAIT_GROWTH_INTERVAL);
        return true;
      }
      if (this.inflight <= 0) idle++;
    }
    return false;
  },

  /** 切换页面后回到回答列表顶部 */
  scrollToAnswerTop: function () {
    const wrapper = dom('.AnswersNavWrapper');
    if (!wrapper) return;
    const top = wrapper.getBoundingClientRect().top + window.scrollY - 72;
    window.scrollTo(0, Math.max(0, top));
  },

  setBarLoading: function (loading: boolean) {
    this.loading = loading;
    const bar = document.getElementById(ID_PAGINATION_BAR);
    if (!bar) return;
    refreshBarState(bar, {
      page: this.currentPage,
      totalPages: Math.max(
        1,
        Math.ceil(this.getItems().length / this.pageSize),
      ),
      count: this.getItems().length,
      loading,
      end: this.isEnd || this.localEnd,
      pageSize: this.pageSize,
    });
  },
};

interface IBarState {
  page: number;
  totalPages: number;
  count: number;
  loading: boolean;
  end: boolean;
  pageSize: number;
}

/** 创建分页栏 DOM 并绑定事件（事件仅绑定一次） */
const createPaginationBar = (): HTMLElement => {
  const bar = domC('div', { id: ID_PAGINATION_BAR });
  const createButton = (innerText: string, onClick: () => void) => {
    const btn = domC('button', {
      className: 'ctz-pagination-btn',
      innerText,
      type: 'button',
    });
    btn.onclick = (e) => {
      e.preventDefault();
      onClick();
    };
    return btn;
  };
  const info = domC('span', { className: 'ctz-pagination-info' });
  const status = domC('span', { className: 'ctz-pagination-status' });
  const inputJump = domC('input', {
    className: 'ctz-pagination-input',
    type: 'number',
    min: '1',
  }) as HTMLInputElement;

  bar.appendChild(createButton('« 首页', () => myAnswerPagination.go(1)));
  bar.appendChild(
    createButton('‹ 上一页', () =>
      myAnswerPagination.go(myAnswerPagination.currentPage - 1),
    ),
  );
  bar.appendChild(info);
  bar.appendChild(
    createButton('下一页 ›', () =>
      myAnswerPagination.go(myAnswerPagination.currentPage + 1),
    ),
  );
  bar.appendChild(
    createButton('末页 »', () =>
      myAnswerPagination.go(myAnswerPagination.totalPagesKnown()),
    ),
  );
  bar.appendChild(inputJump);
  bar.appendChild(
    createButton('跳转', () => {
      const page = +inputJump.value;
      if (page > 0) myAnswerPagination.go(page);
    }),
  );
  bar.appendChild(createButton('重试', () => myAnswerPagination.retry()));
  bar.appendChild(status);
  return bar;
};

/** 刷新分页栏文案与按钮禁用态 */
const refreshBarState = (bar: HTMLElement, state: IBarState) => {
  const buttons = Array.from(
    bar.querySelectorAll('.ctz-pagination-btn'),
  ) as HTMLButtonElement[];
  const btnFirst = buttons[0];
  const btnPrev = buttons[1];
  const btnNext = buttons[2];
  const btnLast = buttons[3];
  const btnJump = buttons[4];
  const btnRetry = buttons[5];
  const info = bar.querySelector('.ctz-pagination-info') as HTMLElement;
  const status = bar.querySelector('.ctz-pagination-status') as HTMLElement;

  info.innerText = `第 ${state.page} / ${state.totalPages} 页 · 每页 ${state.pageSize} 条 · 已加载 ${state.count} 条`;
  const statusText = state.loading ? '加载中...' : state.end ? '已到底部' : '';
  if (status.innerText !== statusText) status.innerText = statusText;

  if (btnFirst) btnFirst.disabled = state.loading || state.page <= 1;
  if (btnPrev) btnPrev.disabled = state.loading || state.page <= 1;
  if (btnNext) btnNext.disabled = state.loading || state.end;
  if (btnLast)
    btnLast.disabled =
      state.loading || !state.end || state.page >= state.totalPages;
  if (btnJump) btnJump.disabled = state.loading;
  if (btnRetry)
    btnRetry.style.display = state.end && !state.loading ? '' : 'none';
};
