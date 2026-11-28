#!/usr/bin/env node
/* ============================================================
 * sync_monlinks.js — 从 x-ui 面板实际数据生成 proxy-mon 监控列表
 *
 * 不再手工维护 links.txt：直接拉取 config.json 里所有面板的
 * 入站/客户端，为每个可生成分享链接的客户端产出一条监控链接。
 * 面板上加减客户端、改端口后重跑本脚本即可，监控与实际配置一致。
 *
 * 用法:
 *   node tools/sync_monlinks.js                    # 生成 <root>/links.txt
 *   node tools/sync_monlinks.js --out /tmp/xx.txt  # 自定义输出
 *   node tools/sync_monlinks.js --only-servers srvyv0sw,srvzmac4
 *   node tools/sync_monlinks.js --skip-disabled    # 跳过停用入站（默认包含并标注）
 * ============================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const args = process.argv.slice(2);
function argOf(k) { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; }
const ROOT = path.resolve(argOf('--root') || path.join(__dirname, '..'));
const OUT = argOf('--out') || path.join(ROOT, 'links.txt');
const ONLY = (argOf('--only-servers') || '').split(',').map(s => s.trim()).filter(Boolean);
const SKIP_DISABLED = args.includes('--skip-disabled');

const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const tester = require(path.join(ROOT, 'tester.js'));
tester.init({ ROOT });

// 面板字段双形态兼容（v3.1.x 返回对象，部分版本返回 JSON 字符串）
function asObj(x, dflt = {}) {
  if (x == null || x === '') return dflt;
  if (typeof x === 'string') { try { return JSON.parse(x); } catch (e) { return dflt; } }
  return x;
}

function panelGet(sv, apiPath) {
  const base = sv.url.replace(/\/+$/, '');
  const mod = base.startsWith('https:') ? https : http;
  const url = base + apiPath;
  return new Promise((resolve, reject) => {
    const req = mod.request(url, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + sv.token, Accept: 'application/json' },
      rejectUnauthorized: false, timeout: sv.timeout || 12000
    }, res => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', c => { buf += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error('响应不是 JSON: ' + buf.slice(0, 80))); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    req.end();
  });
}

(async () => {
  const servers = (cfg.servers || []).filter(s => s.token && (!ONLY.length || ONLY.includes(s.id)));
  if (!servers.length) { console.error('没有可用的服务器（需要 token）'); process.exit(1); }
  const lines = [];
  const header = [`# 由 tools/sync_monlinks.js 自动生成  ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
    '# 来源：面板实际入站/客户端数据；面板变更后重跑本脚本即可同步', '# 格式：一行一条分享链接，# 开头为注释', ''].join('\n');
  let stats = [];

  for (const sv of servers) {
    let list;
    try { list = await panelGet(sv, '/panel/api/inbounds/list'); } catch (e) { console.error(`[${sv.id}] 拉取失败: ` + e.message); continue; }
    const ibs = (list && list.obj) || [];
    const host = new URL(sv.url).hostname;
    const svName = sv.name || sv.id;
    let n = 0; const skipped = [];
    for (const ib0 of ibs) {
      const settings = asObj(ib0.settings);
      const stream = asObj(ib0.streamSettings);
      const clients = settings.clients || [];
      if (!clients.length) continue;
      if (ib0.enable === false && SKIP_DISABLED) continue;
      // 协议白名单；明文 trojan 跳过（Xray 26.x 禁止无 TLS 的 trojan outbound，起不来）
      const sec = stream.security || 'none';
      if (ib0.protocol === 'trojan' && !(sec === 'tls' || sec === 'reality')) {
        skipped.push(`入站#${ib0.id}(${ib0.port}) trojan 无 TLS，跳过 ${clients.length} 个客户端`);
        continue;
      }
      if (!['vless', 'vmess', 'trojan', 'shadowsocks'].includes(ib0.protocol)) {
        skipped.push(`入站#${ib0.id}(${ib0.port}) 协议 ${ib0.protocol} 不支持，跳过 ${clients.length} 个客户端`);
        continue;
      }
      const ib = {
        protocol: ib0.protocol, port: ib0.port, settings, stream,
        svAddress: host
      };
      const dis = ib0.enable === false ? '【停用】' : '';
      for (const c of clients) {
        const link = tester.buildLinkLocal(ib, { email: c.email, raw: c });
        if (!link) { skipped.push(`入站#${ib0.id}(${ib0.port}) 客户端 ${c.email} 缺少 UUID/密码，跳过`); continue; }
        const tag = `${svName}|${ib0.port}|${dis}${c.email}`;
        lines.push(link.replace(/#.*$/, '#' + encodeURIComponent(tag)));
        n++;
      }
    }
    skipped.forEach(s => console.log(`[${svName}] ${s}`));
    stats.push(`[${svName}] ${ibs.length} 入站 → ${n} 条监控链接`);
  }

  if (!lines.length) { console.error('没有生成任何链接'); process.exit(1); }
  fs.writeFileSync(OUT, header + lines.join('\n') + '\n');
  stats.forEach(s => console.log(s));
  console.log(`共 ${lines.length} 条 → ${OUT}`);
})().catch(e => { console.error('失败: ' + e.message); process.exit(1); });
