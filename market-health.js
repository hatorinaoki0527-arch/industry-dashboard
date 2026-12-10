(() => {
'use strict';

const markets = [
  ['china', '中国 A 股', 'Asia/Shanghai'],
  ['japan', '日本', 'Asia/Tokyo'],
  ['us', '美国', 'America/New_York'],
];
const html = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
const isDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const dayOrDash = value => isDay(value) ? value : '—';

function localClock(now, zone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(now);
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return {date: p.year + '-' + p.month + '-' + p.day, time: p.hour + ':' + p.minute};
}

function sessionStatus(market, zone, now) {
  const {date, time} = localClock(now, zone);
  const sessions = market.sessions || {};
  if (!Object.hasOwn(sessions, date)) return {text: '交易日历待核', tone: 'muted'};
  const today = sessions[date];
  const previous = Object.keys(sessions).filter(d => d < date && sessions[d]).sort().at(-1);
  const latest = market.latestDate;
  const required = today && time >= today.ready ? date : previous;
  if (required && (!isDay(latest) || latest < required)) {
    return {text: '待补 ' + required.slice(5), tone: 'warn'};
  }
  if (!today) return {text: '今日休市', tone: 'muted'};
  if (latest === date) return {text: '已归档', tone: 'current'};
  if (time < today.close) return {text: '待当地收盘', tone: 'muted'};
  if (time < today.ready) return {text: '等待收盘数据', tone: 'pending'};
  return {text: '当日数据待补', tone: 'warn'};
}

// Older encrypted packages have no health manifest. Only report values present in their archives.
function legacyMarkets(data) {
  const latestIndustry = days => (days || []).findLast(d =>
    d.rows?.some(r => Number.isFinite(r.level) && Number.isFinite(r.change)));
  const validIndices = d => d.rows.filter(r => Number.isFinite(r.level) && Number.isFinite(r.change)).length;
  const china = latestIndustry(data.cnIndustries?.days);
  const us = latestIndustry(data.usIndustries?.days);
  const jp = data.days?.at(-1);
  const stocks = data.cnStocks?.days?.at(-1);
  const cnCoverage = [];
  if (china) cnCoverage.push({label:'行业', date:china.date, count:validIndices(china), expected:31});
  if (stocks) cnCoverage.push({label:'个股', date:stocks.date, count:stocks.rows?.length,
    expected:data.cnStocks.status?.date === stocks.date ? data.cnStocks.status.expected : null});
  return {
    china:{latestDate:china?.date, coverage:cnCoverage},
    japan:{latestDate:jp?.date, coverage:jp ? [{label:'行业', date:jp.date, count:jp.sectors?.length, expected:33}] : []},
    us:{latestDate:us?.date, coverage:us ? [{label:'行业指数', date:us.date, count:validIndices(us), expected:19}] : []},
  };
}

function ratio(row) {
  const format = n => Number.isSafeInteger(n) && n >= 0 ? n.toLocaleString('zh-CN') : '—';
  return format(row.count) + (Number.isSafeInteger(row.expected) ? '/' + format(row.expected) : '');
}

function publicationText(info, preparedAt) {
  const published = Number.isFinite(Date.parse(info?.modifiedAt));
  const time = published ? info.modifiedAt : info?.builtAt || preparedAt;
  if (!Number.isFinite(Date.parse(time))) return '版本时间待核';
  const {date, time: clock} = localClock(new Date(time), 'Asia/Shanghai');
  return (published ? '网站版本发布' : '数据打包') + ' ' + date + ' ' + clock + '（北京）';
}

function render(data, publication, now = new Date()) {
  const health = data.marketHealth?.version === 1 ? data.marketHealth : {};
  const source = health.markets || legacyMarkets(data);
  const gaps = [], unchecked = [], scopes = [];
  const cards = markets.map(([key, name, zone]) => {
    const market = source[key] || {};
    const status = sessionStatus(market, zone, now);
    for (const row of market.historyGaps || []) gaps.push({name, row});
    if (market.historyChecked !== true) unchecked.push(name);
    if (market.historyScope) scopes.push(name + ' · ' + market.historyScope);
    const coverage = (market.coverage || []).map(row => {
      const partial = Number.isSafeInteger(row.count) && Number.isSafeInteger(row.expected) && row.count < row.expected;
      const dated = isDay(row.date) && row.date !== market.latestDate;
      return '<li' + (partial || dated ? ' class="coverage-incomplete"' : '') + '>' + html(row.label) +
        ' <b>' + ratio(row) + '</b>' + (dated ? '（' + html(row.date) + '）' : '') + '</li>';
    }).join('');
    const incomplete = (market.coverage || []).some(row =>
      !Number.isSafeInteger(row.count) || row.count === 0 ||
      (Number.isSafeInteger(row.expected) && row.count < row.expected) ||
      (isDay(row.date) && isDay(market.latestDate) && row.date < market.latestDate));
    if (status.tone === 'current' && incomplete) {
      status.text = '部分到达'; status.tone = 'pending';
    }
    const issue = market.issue ? '<p class="market-issue">' + html(market.issue) + '</p>' : '';
    return '<article class="health-market"><div class="health-market-title"><h3>' + name + '</h3>' +
      '<span class="health-state ' + status.tone + '">' + html(status.text) + '</span></div>' +
      '<div class="health-date"><span class="sr-only">最新归档 </span><time>' + dayOrDash(market.latestDate) + '</time></div>' +
      (coverage ? '<ul class="health-coverage">' + coverage + '</ul>' : '<p class="health-unavailable">覆盖待核</p>') + issue + '</article>';
  }).join('');
  const gapSummary = gaps.length ? '待补 ' + gaps.length + ' 项' : unchecked.length ? '部分待核' : '已核范围无缺口';
  const gapRows = gaps.map(({name,row}) => '<li>' + html(name) + ' · ' + dayOrDash(row.date) + ' · ' + html(row.label) +
    (Number.isSafeInteger(row.expected) ? ' · 已归档 ' + ratio(row) : '') + '</li>').join('');
  const unknown = unchecked.length ? '<p>' + html(unchecked.join('、')) + '的历史完整性待核验。</p>' : '';
  return '<div class="health-heading"><h2>三地行情更新</h2><span>' +
    html(publicationText(publication, health.preparedAt)) + '</span></div><div class="health-markets">' + cards +
    '</div><details class="health-history"><summary>历史缺口 · ' + gapSummary + '</summary>' +
    (gapRows ? '<ul>' + gapRows + '</ul>' : '') + unknown +
    (health.historyScope ? '<p>' + html(health.historyScope) + '</p>' : '') +
    scopes.map(scope => '<p>' + html(scope) + '</p>').join('') +
    (!gaps.length && !unchecked.length ? '<p>已核对的历史日期均有记录。</p>' : '') + '</details>';
}

const api = {render, sessionStatus};
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else globalThis.MarketHealth = api;
})();
