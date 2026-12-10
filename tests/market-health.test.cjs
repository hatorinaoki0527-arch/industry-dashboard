const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Health = require('../market-health.js');
const Updates = require('../data-updates.js');

const archive = {
  latestDate:'2026-12-09', coverage:[{label:'行业', count:31, expected:31, date:'2026-12-09'}],
  sessions:{'2026-12-09':{close:'15:00', ready:'18:00'}, '2026-12-10':{close:'15:00', ready:'18:00'}},
  historyGaps:[{date:'2026-10-15',label:'申万行业',count:0,expected:31}], historyChecked:true
};

test('exchange timezone and collection cutoff distinguish a not-yet-due close from an overdue one', () => {
  const instant = new Date('2026-12-10T10:30:00Z');
  assert.equal(Health.sessionStatus(archive, 'Asia/Shanghai', instant).tone,'warn');
  assert.equal(Health.sessionStatus(archive, 'America/New_York', instant).text,'待当地收盘');
  assert.equal(Health.sessionStatus(archive, 'Asia/Shanghai', new Date('2026-12-10T08:00:00Z')).text,'等待收盘数据');
  assert.equal(Health.sessionStatus(archive, 'Asia/Shanghai', new Date('2026-12-10T10:00:00Z')).tone,'warn');
});

test('closed sessions retain last valid archive; older outstanding session remains visible', () => {
  const sessions = {'2026-12-24':{close:'13:00',ready:'18:00'},'2026-12-25':null};
  const holiday = new Date('2026-12-25T16:00:00Z');
  assert.equal(Health.sessionStatus({sessions,latestDate:'2026-12-24'},'America/New_York',holiday).text,'今日休市');
  assert.match(Health.sessionStatus({sessions,latestDate:'2026-12-23'},'America/New_York',holiday).text,/12-24/);
  assert.equal(Health.sessionStatus({sessions},'Asia/Tokyo',new Date('2027-01-05T05:30:00Z')).text,'交易日历待核');
});

test('latest dates, coverage with distinct dates, and historical gaps stay separate', () => {
  const data = {marketHealth:{version:1, preparedAt:'2026-12-10T02:00:00Z',markets:{
    china:{...archive,latestDate:'2026-12-10',coverage:[{label:'行业',date:'2026-12-09',count:31,expected:31},
      {label:'个股',date:'2026-12-10',count:5219,expected:5222}],historyScope:'自 9 月起'},
    japan:{latestDate:'2026-12-09',coverage:[{label:'个股',count:3899,expected:null}],historyChecked:false},
    us:{latestDate:'2026-12-08',coverage:[],historyChecked:true}
  }}};
  const markup = Health.render(data, null, new Date('2026-12-10T11:00:00Z'));
  assert.match(markup, /部分到达/);
  assert.match(markup, /31\/31<\/b>（2026-12-09）/);
  assert.match(markup, /5,219\/5,222/);
  assert.match(markup, /历史缺口 · 待补 1 项/);
  assert.match(markup, /2026-10-15 · 申万行业 · 已归档 0\/31/);
  assert.match(markup, /日本的历史完整性待核验/);
  assert.match(markup, /自 9 月起/);
  assert.match(markup, /<time>2026-12-08/);
  assert.doesNotMatch(markup, /3,899\/|<details[^>]+open/);
  assert.match(markup, /数据打包 2026-12-10 10:00/);
});

test('old encrypted bundles do not count placeholder industry rows or claim complete history', () => {
  const old = {days:[{date:'2026-12-08',sectors:[]}],cnIndustries:{days:[
    {date:'2026-12-08',rows:[{level:1,change:1}]},{date:'2026-12-09',rows:[{level:null,change:null}]}
  ]},usIndustries:{days:[]}};
  const markup = Health.render(old,{modifiedAt:'Thu, 10 Dec 2026 01:58:35 GMT'});
  assert.equal((markup.match(/<time>2026-12-08/g) || []).length,2);
  assert.match(markup,/网站版本发布 2026-12-10 09:58/);
  assert.match(markup,/交易日历待核/);
  assert.doesNotMatch(markup,/历史日期均有记录|<time>2026-12-09/);
});

test('receipt timestamp is surfaced only after the confirmed vault is active',async () => {
  const old='a'.repeat(64), next='b'.repeat(64), modified='Thu, 10 Dec 2026 01:58:35 GMT';
  const events=[];
  const env={location:{href:'https://example.test/'},setTimeout(){},clearTimeout(){},addEventListener(){},removeEventListener(){},
    document:{addEventListener(){},removeEventListener(){}},
    fetch:async()=>({ok:true,headers:{get:()=>modified},json:async()=>({version:1,vaultSha256:next,builtAt:'2026-12-10T01:55:47Z'})})};
  const bad=Updates.install({env,initialSha:old,refresh:async()=>old,notify:(...n)=>events.push(n)});
  await new Promise(setImmediate);
  assert.deepEqual(events.map(n=>n[0]),['loading','offline']);
  bad.stop();events.length=0;
  const good=Updates.install({env,initialSha:old,refresh:async()=>next,notify:(...n)=>events.push(n)});
  await new Promise(setImmediate);
  assert.equal(events.at(-1)[1].modifiedAt,modified);
  good.stop();
});

test('dashboard unlock, refresh, lock and delivery reference the shared home panel',()=>{
  const read = f => fs.readFileSync(path.join(__dirname,'..',f),'utf8');
  assert.match(read('index.html'),/id="marketHealth"/);
  assert.match(read('app.js'),/DATA=data;publicationInfo=null;renderMarketHealth\(\)/);
  assert.match(read('app.js'),/\$\('marketHealth'\)\.replaceChildren\(\)/);
  assert.match(read('.github/workflows/daily-update.yml'),/cp index.html market-health.js/);
});
