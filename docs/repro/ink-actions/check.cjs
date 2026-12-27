// Only on a fresh isolated tools/repro_dev_server.py instance.
const {chromium}=require('../../../browser-extension/node_modules/playwright');
const base='http://127.0.0.1:'+Number(process.argv[2] || 18196);
(async()=>{
  const browser=await chromium.launch();
  try {
    const p=await browser.newPage({viewport:{width:1320,height:830}});
    p.setDefaultTimeout(4000);
    const errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    const req=p.request;
    await req.post(base+'/api/auth/login',{data:{user:'hamid'}});
    const customer=await req.post(base+'/api/customers',{data:{name:'Ada',company:'Paper Studio '+Date.now().toString().slice(-4)}});
    const {id}=await customer.json();
    await p.goto(base);
    await p.waitForSelector('#roomBrand:visible');
    await p.evaluate(()=>closeWhatsNewModal());
    const shot=async (name,selector)=>{
      if(!process.env.SHOTS)return;
      await p.waitForTimeout(450);
      await p.locator(selector).first().screenshot({path:process.env.SHOTS+'/'+name+'.png'});
    };
    const counts={};
    const icons=sel=>p.locator(sel).evaluateAll(els=>els.filter(e=>{
      const icon=e.querySelector('.ui-icon,svg.hi');
      return icon && icon.getBoundingClientRect().width>=14 && (e.ariaLabel || e.dataset.tip || e.title);
    }).length);
    // Exercise the visual reset without scheduling anything or calling a write API.
    counts.tidy=await p.evaluate(async()=>{
      const button=document.querySelector('[onclick="arrangeOverdueReminders(this)"]');
      const saved={api,loadDashboard,dashboardReminders,confirm:window.confirm,showToast};
      try {
        api=async()=>({});
        loadDashboard=async()=>{};
        window.confirm=()=>true;
        showToast=()=>{};
        dashboardReminders=[{id:1,remind_date:'2020-01-01'}];
        arrangeOverdueReminders(button);
        await Promise.resolve();
        return button.querySelectorAll('svg[data-hand=tidy]').length;
      } finally {Object.assign(window,saved)}
    });
    await p.locator('#roomBrand').click();
    await shot('nav','.room-index-more');
    counts.nav=await icons('.room-index-more button:not([hidden])');
    await p.keyboard.press('Escape');
    await p.evaluate(()=>switchPage('customers'));
    await p.waitForSelector('.ld-ent');
    await shot('ledger','.ld-views-row');
    counts.tools=await icons('.ld-tools button');
    await p.locator('.ld-tools button').first().click();
    await p.waitForSelector('#customerAdvancedFilters:visible');
    await p.locator('.ld-tools button').first().click();
    await p.evaluate(id=>openEditModal(id),id);
    await p.locator('[data-customer-tab=editTabContacts]').click();
    await p.waitForTimeout(400);
    await p.evaluate(()=>renderContacts([{id:123,name:'Ana López',phone:'+34 910 000 000',email:'ana@example.com',whatsapp:'+34 910 000 000'}]));
    await p.locator('#contactsList .cw-prow').hover();
    await shot('contact','#contactsList');
    counts.contact=await icons('#contactsList button');
    await p.locator('#contactsList .cw-contact-phone').focus();
    await p.keyboard.press('Tab');
    await p.waitForTimeout(180);
    const tip=await p.locator('.hand-tip.is-on').first().textContent({timeout:600}).catch(()=>'');
    await p.locator('[data-customer-tab=editTabFiles]').click();
    await p.waitForTimeout(400);
    await p.evaluate(()=>renderCustomerFiles([{id:3,original_name:'Sample catalogue.pdf',file_size:16400,created_at:'2026-12-12',category:'产品资料'}]));
    await p.locator('#customerFilesList .cw-prow').hover();
    await shot('file','#customerFilesList');
    counts.file=await icons('#customerFilesList button');
    await p.locator('[data-customer-tab=editTabTasks]').click();
    await p.waitForTimeout(400);
    await p.evaluate(()=>renderCustomerTasks([{id:7,title:'确认色板数量',remind_date:'2027-01-04'}]));
    await p.locator('#customerTasksList .cw-prow').hover();
    await shot('task','#customerTasksList');
    counts.task=await icons('#customerTasksList button');
    await p.setViewportSize({width:390,height:844});
    await shot('small','#customerTasksList');
    const overflow=await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
    console.log(JSON.stringify({counts,tip,overflow,errors}));
    if(counts.tidy!==1||counts.nav<5||counts.tools!==4||counts.contact!==5||counts.file!==3||counts.task<2||!tip.includes('复制')||overflow>0||errors.length)process.exitCode=20;
  } finally {await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
