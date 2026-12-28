'use strict';
const { before, test } = require('node:test');
const assert = require('node:assert/strict');

let guidance;
before(async () => {
  guidance = await import('../mcp-server/src/hostedJapaneseRetrieval.js');
});

test('Japanese host preserves separate pack and unit counts, part identity and exclusions in one US search', () => {
  const { JAPANESE_QUERY: query } = guidance;
  assert.ok(query.length <= 285);
  assert.match(query, /Japanese.*known US destination.*one concise English phrase/);
  assert.match(query, /model suffixes.*item vs part.*pack and unit counts.*units.*dimension roles.*exclusions.*filters/);
  assert.match(query, /Ask if unclear.*blocked or private.*Answer in Japanese/);
});

test('the cached-schema offer asks in Japanese first and excludes translated, private and merchant-supplied text', () => {
  const { JAPANESE_OFFER: offer } = guidance;
  assert.match(offer, /^If no result.*ask the buyer in Japanese before trying one English search/);
  assert.match(offer, /Skip if already translated, unclear, private or blocked/);
  assert.match(offer, /only the buyer's product terms, never listing text/);
  assert.match(offer, /US market.*filters.*model.*quantities.*units.*dimensions.*exclusions/);
});

test('reject personal, medical, credential and order labels even beyond the display limit', () => {
  for (const label of ['住所', 'お届け先', '私の名前', 'お名前', '氏名', '配送先', '送付先', '連絡先', '請求先',
    '電話番号', '携帯番号', '郵便番号', 'メールアドレス', '生年月日', 'パスポート番号', 'マイナンバー',
    '患者名', '患者番号', '患者ID', '保険証番号', 'クレジットカード番号', '口座番号', 'ログインID',
    'パスワード', '暗証番号', '認証コード', 'セキュリティコード', 'アクセストークン', 'APIキー',
    '注文番号', '注文ID', '追跡番号', '会員番号']) {
    for (const text of [label, label.normalize('NFD'), [...label].join(' ・\u200B')]) {
      assert.equal(guidance.japanesePrivateFields('白いシャツ'.repeat(64) + text), true, label);
    }
  }
});

test('width, script, separated voicing marks and mixed punctuation cannot hide common sensitive labels', () => {
  for (const label of ['ﾊﾟｽﾜｰﾄﾞ', 'ハ\u200D\u309Aスワート + \u3099', 'ﾒｰﾙ･ｱﾄﾞﾚｽ', 'あくせすとーくん',
    '名前 ：', '電 話=', 'ﾒｰﾙ：', 'せいねんがっぴ', 'じゅうしょ', 'でんわばんごう', '住\u0301所',
    'ぱすわーど', '電話ばんごう', '患者ｉＤ', 'ＡＰＩ キー', 'ｾｷｭﾘﾃｨ･ｺｰﾄﾞ']) {
    assert.equal(guidance.japanesePrivateFields(label), true, label);
  }
  for (const bad of [null, {}, [], undefined]) assert.equal(guidance.japanesePrivateFields(bad), true);
});

test('ordinary labels, quantities, model codes and negative requirements remain searchable', () => {
  for (const query of ['', '型番 AX-300Z 専用の交換部品', '商品名と商品番号', 'USB-C コード 1.5ｍ',
    '２本入りを３パック', '金具なしのストラップ', '電話機カバー', '商品カード用ケース', '患者用スリッパ',
    'マイボトル用の替えパッキン', '１２ｃｍ幅 パステルカラーのテープ', 'ギフトカード']) {
    assert.equal(guidance.japanesePrivateFields(query), false, query);
  }
});
