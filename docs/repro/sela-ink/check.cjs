// Run on an isolated repro_dev_server with the fixture from tools/repro_inbox_progress.cjs.
const { chromium } = require('../../../browser-extension/node_modules/playwright');
const base = 'http://127.0.0.1:' + Number(process.argv[2] || 18196);
(async () => {
  const b = await chromium.launch();
  try {
    const p = await b.newPage({viewport:{width:1360,height:850}});
    const req = p.request;
    p.setDefaultTimeout(4500);
    const created = await req.post(base + '/api/integrations/sela/threads', {
      headers: { Authorization: 'Bearer trosa_sela_dialogue_test_token' },
      data: { title: 'Northwind', text: '有联系邮箱吗？', subject: 'prospect:ink-' + Date.now() }
    });
    const {id} = (await created.json()).thread;
    await req.post(base + '/api/auth/login', {data:{user:'hamid'}});
    await p.goto(base);
    await p.waitForSelector('#roomBrand:visible');
    await p.evaluate(() => { closeWhatsNewModal(); switchPage('dialogue'); });
    await p.waitForSelector('.dialogue-thread-title');
    await req.post(base + '/api/inbox/threads/' + id + '/reply', {
      data:{text:'Northwind 的联系人是 Ana，邮箱 ana@northwind.com，帮我存一下。',seen_revision:1}
    });
    await p.evaluate(id => selectDialogueThread(id), id);
    await p.waitForSelector('.dialogue-msg--writing');
    // Drive the real renderer independently of the 1.8 s polling interval.
    await p.evaluate(() => dialogueProgressStop());
    const stages = [
      ['idle','',[]], ['read','正在看你的消息',[]],
      ['think','已查完 Northwind 的资料，正在想下一步',['Northwind']],
      ['lookup','正在查 Northwind 的资料',['Northwind']],
      ['write','正在保存邮箱 ana@northwind.com',['ana@northwind.com']],
      ['think','已保存邮箱 ana@northwind.com，正在想下一步',['northwind.com']],
      ['idle','正在处理',[]]
    ];
    const results = [];
    for (const [expected,text,marks] of stages) {
      await p.evaluate(progress => paintDialogueProgress(progress),{text,marks});
      await p.waitForTimeout(420);
      const state = await p.evaluate(() => ({
        mode: document.querySelector('.dialogue-msg--writing [data-ink]')?.dataset.ink || null,
        mark: document.querySelector('.dialogue-mark')?.textContent || '',
        running: document.querySelector('.dialogue-msg--writing')?.getAnimations({subtree:true}).some(a=>a.effect.getTiming().iterations === Infinity)
      }));
      results.push({expected,...state});
      if (process.env.SHOTS) await p.locator('#dialogueMessages').screenshot({path: process.env.SHOTS + '/' + results.length + '.png'});
    }
    await p.emulateMedia({reducedMotion:'reduce'});
    await p.waitForFunction(() => !document.querySelector('.dialogue-msg--writing').getAnimations({subtree:true}).length);
    const reduced = await p.locator('.dialogue-msg--writing').evaluate(e=>e.getAnimations({subtree:true}).length);
    console.log(JSON.stringify({results,reduced}));
    if (results.some(r=>r.expected!==r.mode || !r.running) || reduced || results[5].mark.toLowerCase()!=='northwind.com') process.exitCode=20;
  } finally { await b.close(); }
})().catch(e=>{console.error(e);process.exitCode=1});
