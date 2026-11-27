"use strict";

// 项目栏目的“最后提交”时间。
// 访客的浏览器直接向 GitHub 公开 API 读取每个仓库最新一次提交的时间：
// 不需要登录、不发送 Cookie，结果只放在本页内存中，不写入 localStorage
// 或其他浏览器存储。读取失败时只改变这一行文字，项目卡片其余内容不受影响。
(() => {
  const pad = (value) => String(value).padStart(2, "0");

  // 统一按北京时间显示为 YYYY-MM-DD HH:mm，与“时间”一栏的写法一致。
  const format = (iso) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(new Date(iso))
        .map((part) => [part.type, part.value]),
    );
    return `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${parts.hour}:${parts.minute}`;
  };

  const lastCommit = async (repository) => {
    const response = await fetch(`https://api.github.com/repos/${repository}/commits?per_page=1`, {
      headers: { Accept: "application/vnd.github+json" },
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (response.status === 403 || response.status === 429) throw new Error("rate-limited");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const commit = (await response.json())[0]?.commit;
    const date = commit?.committer?.date ?? commit?.author?.date;
    if (!date) throw new Error("no commits");
    return date;
  };

  for (const element of document.querySelectorAll("time[data-last-commit]")) {
    const repository = element.dataset.lastCommit;
    element.textContent = "读取中…";
    lastCommit(repository)
      .then((date) => {
        element.dateTime = date;
        element.textContent = format(date);
        element.title = "来自 GitHub";
      })
      .catch((error) => {
        element.textContent = error.message === "rate-limited" ? "GitHub 暂时限流" : "暂时无法读取";
      });
  }
})();
