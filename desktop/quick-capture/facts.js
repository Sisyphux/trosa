'use strict';

// Only GET projections enter this reader. Questions narrow the current customer's
// evidence locally, never opening a thread or sending the query to a model.
function customerReader(cap, root) {
  const body = root.querySelector('#evidence');
  const query = root.querySelector('#question');
  const tabs = root.querySelectorAll('[data-section]');
  const fold = root.querySelector('#fold');
  const search = root.querySelector('#find');
  const queryRow = root.querySelector('#queryRow');
  // Use the same drawn underline as the main window's handUnderlined.
  const stroke = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  stroke.setAttribute('class', 'tab-stroke');
  stroke.setAttribute('viewBox', '0 0 100 8');
  stroke.setAttribute('preserveAspectRatio', 'none');
  stroke.setAttribute('aria-hidden', 'true');
  stroke.innerHTML = '<path pathLength="100" d="M1 5c16-3 33-2 50-1s33 1 48-2"/>';
  function markTab(asking) {
    const selected = asking ? search : [...tabs].find(tab => tab.dataset.section === active);
    tabs.forEach(tab => tab.setAttribute('aria-pressed', String(tab === selected)));
    if (selected && stroke.parentNode !== selected) selected.append(stroke);
  }
  function setFolded(folded) {
    root.toggleAttribute('data-folded', folded);
    fold.setAttribute('aria-expanded', String(!folded));
    fold.title = folded ? '展开资料' : '收起资料';
    fold.setAttribute('aria-label', fold.title);
    search.setAttribute('aria-expanded', String(!folded && !queryRow.hidden));
  }
  function expand() {
    root.removeAttribute('data-compact');
    setFolded(false);
  }
  function find() {
    expand();
    queryRow.hidden = false;
    search.setAttribute('aria-expanded','true');
    query.focus();
    query.select();
  }
  function dismissSearch() {
    if (queryRow.hidden || root.hasAttribute('data-folded')) return false;
    queryRow.hidden = true;
    query.value = '';
    previous = null;
    search.setAttribute('aria-expanded','false');
    render();
    search.focus();
    return true;
  }
  fold.onclick = () => root.hasAttribute('data-folded') ? expand() : setFolded(true);
  search.onclick = () => { if (!dismissSearch()) find(); };
  // Fade only the clipped edge, never the last readable line in a short list.
  function showContinuation() {
    body.toggleAttribute('data-continuation', body.scrollHeight - body.clientHeight - body.scrollTop > 2);
  }
  body.addEventListener('scroll', showContinuation, { passive:true });
  if (window.ResizeObserver) new ResizeObserver(showContinuation).observe(body);
  const quote = /报价|单价|价格|价目|有效期|运费|折扣|quot(?:e|ation)|price|\b(?:CIF|FOB|EXW|CFR|DDP|USD|RMB|CNY|EUR|GBP)\b|[$€¥£]\s*\d|\d\s*(?:USD|元\/)/i;
  let customer, reading, active, rows, mailFailed, previous;
  function node(tag, text, cls) {
    const el = document.createElement(tag);
    el.textContent = text || '';
    if (cls) el.className = cls;
    return el;
  }
  function action(label, fn) {
    const el = node('button', label);
    el.type = 'button';
    el.onclick = fn;
    return el;
  }
  function date(row) {
    return String(row.occurred_on || row.follow_date || row.sent_date || row.remind_date || row.created_at || '').slice(0, 10);
  }
  function plain(value) {
    return String(value || '').replace(/<\/?(?:mark|strong|em|b|i)>/gi, '').replace(/(?:<br\s*\/?>|&lt;br\s*\/?&gt;)/gi, '\n');
  }
  function showProfile(data) {
    const profile = root.querySelector('#profile');
    const name = root.querySelector('#companyName'), bio = root.querySelector('#companyBio');
    const country = root.querySelector('#country'), website = root.querySelector('#website');
    name.textContent = data?.company || data?.name || '';
    const error = root.querySelector('#companyError');
    error.hidden = true;
    const id = Number(customer?.id);
    name.disabled = !cap.openCustomerWindow || !Number.isSafeInteger(id) || id <= 0;
    name.onclick = async () => {
      const token = reading;
      error.hidden = true;
      try {
        if (await cap.openCustomerWindow(id)) return;
      } catch { /* Keep drafts intact if the desktop window cannot open. */ }
      if (token === reading) error.hidden = false;
    };
    country.textContent = data?.country || '';
    bio.textContent = plain(data?.profile).trim();
    bio.hidden = !bio.textContent;
    website.hidden = true;
    website.textContent = website.title = '';
    website.onclick = null;
    profile.hidden = !cap.chat || !data;
    if (!data?.website || !cap.openExternal) return;
    const address = String(data.website).trim().split(/[\s,，;；]+/)[0];
    if (!address || (/^[a-z][\w+.-]*:/i.test(address) && !/^https?:\/\//i.test(address))) return;
    try {
      const url = new URL(/^https?:\/\//i.test(address) ? address : 'https://' + address);
      if (!/^https?:$/.test(url.protocol) || !url.hostname.includes('.') || url.username || url.password) return;
      website.textContent = url.hostname.replace(/^www\./i,'') + ' ↗';
      website.title = url.href;
      website.onclick = () => cap.openExternal(url.href);
      website.hidden = false;
    } catch { /* Invalid addresses have no action. */ }
  }
  function index(data, mail) {
    const history = [];
    function add(item, label, text, when = date(item), isQuote = false) {
      if (text) history.push({ date:when, text, label, quote:isQuote || quote.test(text) });
    }
    for (const item of data.follow_history || []) {
      // Omit a generated heading only if the same spec starts the price line.
      const spec = item.activity_type==='quote' && String(item.subject || '').match(/^(.+?)报价$/);
      const duplicate = spec && String(item.content || '').startsWith(spec[1].trim());
      const parts = [duplicate ? '' : item.subject, item.content, item.result && '结果 · ' + item.result,
        item.next_plan && '下一步 · ' + item.next_plan].filter(Boolean);
      const isQuote = item.activity_type === 'quote';
      const label = isQuote ? '报价' + (item.contact_name ? ' · ' + item.contact_name : '') :
        item.direction === 'inbound' ? '客户' : item.direction === 'outbound' ? '我方' : '沟通';
      add(item,label,[...new Set(parts)].map(plain).join('\n'),date(item),isQuote);
    }
    for (const item of mail || data.outreach_emails || []) {
      if (item.customer_id != null && Number(item.customer_id) !== Number(data.id)) continue;
      const text = [...new Set([item.subject, item.body || item.content].filter(Boolean))].map(plain).join('\n');
      const bounced = (item.reply_status || item.delivery_status) === 'bounced';
      add(item,bounced ? '邮件退信' : '我方邮件',text || '未保存正文');
      if (!bounced && item.reply_content) add(item,'客户回信',plain(item.reply_content),String(item.reply_date || '').slice(0,10));
    }
    const newest = (a,b) => b.date.localeCompare(a.date);
    history.sort(newest);
    const files = (data.files || []).map(f => ({ date:date(f), text:f.original_name, label:f.category || '附件',
      file:f, quote:quote.test([f.original_name,f.category].join(' ')) }));
    const tasks = (data.reminders || []).map(t => ({ date:date(t), text:[t.title || t.content,t.reason].filter(Boolean).join('\n'), label:'待办' }));
    const contacts = (data.contacts || []).map(c => ({ text:[c.name,c.position,c.email,c.phone,c.whatsapp].filter(Boolean).join(' · '), label:'联系人' }));
    // The most recent exchange stays visible even with many future reminders.
    const timeline = [...history.slice(1),...tasks,...files].sort(newest);
    if (history.length) timeline.unshift(history[0]);
    return { history, files, tasks, contacts, timeline, quotes:timeline.filter(r => r.quote) };
  }
  function answer(question) {
    const patterns = [
      [/报价|价格|多少钱|单价|报过|价钱|币种|条款|有效期|报价单|quote|price/i,'quotes'],
      [/待办|跟进|提醒|下步|下一步|什么时候联系/,'tasks'],
      [/附件|文件|截图|文档/,'files'], [/联系人|邮箱|电话|手机|找谁/,'contacts'],
      [/最近|上次|上回|沟通|聊了什么|哪天联系/,'history']
    ];
    const target = patterns.find(([test]) => test.test(question))?.[1];
    const refine = /^(那|还有|之前|更早|其中|这|上一个|上一条)|呢[?？]?$/.test(question);
    const latestQuote = target === 'quotes' && /上次|最近|上回/.test(question);
    const terms = question.match(/\d+(?:\.\d+)?\s*(?:mm|cm|kg|m²|吨|天)|\b(?:FOB|CIF|EXW|DDP|CFR|USD|EUR|CNY|RMB)\b|样品|寄样|运费|交期|付款|账期|含税|有效期|试切|测试|包装|规格|厚度|尺寸|颜色|到货|地址|合同|订单|发票/gi) || [];
    const pool = refine && previous && !latestQuote && !['tasks','files','contacts'].includes(target) ? previous : target ? rows[target] :
      [...rows.history,...rows.tasks,...rows.files,...rows.contacts];
    const key = question.replace(/[?？。！]|上次|最近|请问|有没有|查一下|帮我查|什么|多少|怎么|哪天|时候|^(那|还有)|[了呢吗的呀]/g,'').trim();
    if (!terms.length && !target && key && !/^(之前|更早|上一个|上一条)$/.test(key)) terms.push(key);
    if (target === 'quotes' && /币种|货币/.test(question)) {
      const currency = /(?:USD|EUR|CNY|RMB|GBP|JPY|[$€£¥]|美元|人民币|欧元)/i;
      if (!pool.some(r => currency.test(r.text))) return [];
    }
    const norm = v => v.toLowerCase().replace(/\s/g,'');
    let hits = pool.filter(r => terms.every(t => norm(r.date + ' ' + r.text).includes(norm(t))));
    if (/更早|上一个|上一条/.test(question)) hits = hits.slice(1);
    if (hits.length) previous = hits;
    return hits;
  }
  function entry(row, open) {
    if (row.file) {
      const f = row.file;
      const link = action('', () => cap.preview(customer.id, Number(f.id)));
      link.append(node('time',row.date || row.label), node('span',row.text), node('small',f.missing ? '文件缺失' : '↗'));
      link.disabled = !!f.missing;
      link.className = 'file';
      return link;
    }
    if (cap.chat) {
      const rowEl = node('article','','event');
      const meta = node('div','','event-meta');
      const original = node('div',row.text,'original');
      original.dataset.author = [row.date,row.label].filter(Boolean).join(' · ');
      const cite = action('', () => root.dispatchEvent(new CustomEvent('cite', {detail:original})));
      cite.className = 'cite';
      cite.title = '引用这条记录';
      cite.setAttribute('aria-label',cite.title);
      cite.textContent = '引用';
      cite.onmousedown = event => event.preventDefault();
      const stamp = node('time',row.date);
      if (/^\d{4}-\d\d-\d\d$/.test(row.date)) {
        const [year,month,day] = row.date.split('-').map(Number);
        stamp.dateTime = stamp.title = row.date;
        stamp.textContent = (year===new Date().getFullYear()?'':year+'年')+month+'月'+day+'日';
      }
      meta.append(node('b',row.label),stamp,cite);
      if (row.quote) {
        const price = /(?:USD|EUR|CNY|RMB|GBP|\$|¥|€)\s*[\d,.]+(?:\/[A-Za-z]+)?/gi;
        let last=0;
        for (const match of row.text.matchAll(price)) {
          if (!last) original.replaceChildren();
          original.append(row.text.slice(last,match.index),node('strong',match[0]));
          last=match.index+match[0].length;
        }
        if (last) original.append(row.text.slice(last));
      }
      rowEl.append(meta,original);
      if (row.text.length > 92 || row.text.split('\n').length > 4) {
        original.classList.add('short');
        const expandText = action('展开', () => {
          const short = original.classList.toggle('short');
          expandText.textContent = short ? '展开' : '收起';
          rowEl.toggleAttribute('data-picked', !short);
        });
        rowEl.append(expandText);
      }
      return rowEl;
    }
    const detail = document.createElement('details');
    const title = document.createElement('summary');
    title.append(node('time',row.date || row.label), node('span',row.text || row.label,'excerpt'),
      node('small',row.date ? row.label : '','kind'));
    const original = node('div',row.text,'original');
    detail.append(title, original);
    title.onclick = () => { detail.toggleAttribute('data-picked', !detail.open); };
    detail.ontoggle = () => {
      showContinuation();
      if (!detail.open || !detail.isConnected || !detail.matches(':focus-within')) return;
      const offset = title.getBoundingClientRect().top - body.getBoundingClientRect().top;
      if (offset < 0 || offset + detail.offsetHeight > body.clientHeight) body.scrollTop += offset;
    };
    detail.open = open;
    for (const match of row.text.matchAll(/客户文件\s*#(\d+)/g)) {
      const file = rows.files.find(r => Number(r.file.id) === Number(match[1]));
      if (file) detail.append(entry(file));
    }
    return detail;
  }
  function render(ask = false) {
    if (!rows) return;
    const q = ask && query.value.trim();
    markTab(!!q);
    body.replaceChildren();
    const list = q ? answer(q) : rows[active];
    if (mailFailed) body.append(action('邮件正文读取失败 · 重试', () => load(customer)));
    if (!list.length) body.append(node('p',q ? '未找到匹配的记录' : active === 'quotes' ? '未找到报价相关记录' : active === 'tasks' ? '暂无待办' : active === 'files' ? '暂无附件' : '暂无记录'));
    if (q && list.length) body.append(node('small', '相关记录 · ' + list.length));
    let count = 0;
    function more() {
      const end = Math.min(count + 15, list.length);
      for (;count < end;count++) body.append(entry(list[count], count === 0 && (!!q || active === 'quotes')));
      if (count < list.length) {
        const button = action('更多', () => { button.remove(); more(); });
        body.append(button);
      }
      showContinuation();
    }
    more();
    body.scrollTop = 0;
    showContinuation();
  }
  async function load(value, section = 'history', initial, compact = false) {
    root.toggleAttribute('data-compact', compact);
    queryRow.hidden = true;
    setFolded(false);
    customer = value;
    showProfile(value);
    const token = reading = {};
    active = [...tabs].some(tab => tab.dataset.section === section) ? section : 'history';
    rows = previous = null;
    root.hidden = !customer;
    query.value = '';
    body.replaceChildren();
    markTab(false);
    tabs.forEach(tab => { tab.querySelector('small').textContent = ''; });
    if (!customer) return;
    body.append(node('p','读取中…'));
    const id = Number(customer.id);
    const mail = cap.read(id,'mail').catch(() => null);
    try {
      const data = initial || await cap.read(id,'facts');
      if (token !== reading) return;
      if (!data || (data.id != null && Number(data.id) !== id)) throw new Error('客户不匹配');
      showProfile(data);
      mailFailed = false;
      rows = index(data);
      function paint() {
        tabs.forEach(tab => { tab.querySelector('small').textContent = rows[tab.dataset.section].length; });
        render(!!query.value.trim());
      }
      paint();
      const messages = await mail;
      if (token !== reading) return;
      mailFailed = !Array.isArray(messages);
      if (mailFailed || messages.length) {
        const old = body.scrollTop;
        rows = index(data, mailFailed ? null : messages.filter(m => Number(m.customer_id) === id));
        // A late mail response must not replace the source the user opened.
        const selected = body.querySelector('details[data-picked][open],.event[data-picked]') || body.contains(window.getSelection()?.anchorNode);
        if (selected) {
          tabs.forEach(tab => { tab.querySelector('small').textContent = rows[tab.dataset.section].length; });
          if (mailFailed) body.append(action('邮件正文读取失败 · 重试', () => load(customer,active)));
        } else {
          paint();
          body.scrollTop = old;
        }
      }
    } catch {
      if (token === reading) body.replaceChildren(action('客户资料读取失败 · 重试', () => load(customer,active)));
    }
  }
  tabs.forEach(tab => tab.onclick = () => {
    expand();
    queryRow.hidden = true;
    search.setAttribute('aria-expanded','false');
    query.value = '';
    active = tab.dataset.section;
    markTab(false);
    previous = null;
    render();
  });
  function ask() { render(true); query.select(); }
  query.onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); e.stopPropagation(); ask(); }
  };
  root.querySelector('#ask').onclick = ask;
  query.oninput = () => { if (!query.value) render(); };
  return { load, find, dismissSearch, section: () => active };
}
