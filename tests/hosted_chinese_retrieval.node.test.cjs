'use strict';
const { before, test } = require('node:test');
const assert = require('node:assert/strict');

let guidance;
before(async () => {
  guidance = await import('../mcp-server/src/hostedChineseRetrieval.js');
});

test('Chinese requests preserve the original script and constraints through one US search', () => {
  const { CHINESE_QUERY, CHINESE_OFFER } = guidance;
  assert.ok(CHINESE_QUERY.length <= 285, 'leave room for the other host instructions');
  assert.match(CHINESE_QUERY, /Chinese.*US delivery.*one English phrase/);
  assert.match(CHINESE_QUERY, /pack count, size/);
  assert.match(CHINESE_QUERY, /Simplified or Traditional Chinese/);
  assert.match(CHINESE_QUERY, /Ask if unclear/);
  for (const instruction of [CHINESE_QUERY, CHINESE_OFFER]) {
    for (const term of ['brand', 'model', 'accessory', 'color', 'material', 'exclusions', 'dimensions',
      'units', 'filters', 'private', 'blocked']) assert.ok(instruction.includes(term), term);
  }
  assert.match(CHINESE_OFFER, /original request was Chinese.*no result.*ask the buyer in Chinese before trying one English search/);
  assert.match(CHINESE_OFFER, /Skip if already translated/);
  assert.match(CHINESE_OFFER, /never listing text/);
});

test('either script vetoes personal labels, including values disguised by spacing or punctuation', () => {
  for (const label of ['密碼', '密 码', '驗證碼', '验\u200b证\u200d码', '認證碼', '校验码', '安全碼',
    '简讯码', '短信碼', '动态口令', '金鑰', 'API 密钥', '收貨地址', '住址', '收货人', '收件人',
    '访问令牌', '存取權杖', '患者姓名', '病歷號', '邮政编码', '郵遞區號',
    '姓-名：', '姓名是', '我的名字', '我的郵箱', '電子郵件', '电子邮箱', '手 机 号', '手機號碼',
    '電話號碼', '電話＋１', '手機＝', '联络方式', '聯繫方式', '聯絡人：', '電郵：',
    '身份证号', '身分證字號', '護照號碼', '证件号码', '出生日期', '银行卡号', '信用卡號',
    '帳號', '账号', '訂單編號', '订单号码', '物 流 单 号', '密-碼', '身\u0301分·證·字·號']) {
    assert.equal(guidance.chinesePrivateFields('黑色手袋 ' + label + ' sample'), true, label);
  }
  assert.equal(guidance.chinesePrivateFields('水瓶'.repeat(130) + '驗\uFE0F證碼'), true);
  assert.equal(guidance.chinesePrivateFields(null), true);
});

test('avoid mistaking ordinary products, accessory names and mixed-script measurements for private fields', () => {
  for (const words of ['無香料身體乳', '紅色 750ml 不鏽鋼水瓶', 'Sony WH-1000XM5 替換耳墊',
    '宽10mm的红色缎带', '不带排水孔的陶瓷肥皂碟', '兩盒，每盒 12 包', '電話支架', '手机壳',
    '護照夾', '信用卡套', '信箱', '姓名貼紙', '聯絡簿', '门口邮箱', 'HDMI ２ｍ 高清线']) {
    assert.equal(guidance.chinesePrivateFields(words), false, words);
  }
});
