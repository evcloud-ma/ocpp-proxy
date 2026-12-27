import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rich } from '../src/web/app/markup.ts';

test('every line break is kept', () => assert.equal(rich('ACME\n\n\nStreet 1\r\nCity\n\n'), '<p>ACME</p><p><br></p><p><br></p><p>Street 1</p><p>City</p>'));
test('headings, lists, emphasis and links', () => {
  assert.equal(rich('# Hi\n- a\n- **b** *c*\nend'), '<h3>Hi</h3><ul><li>a</li><li><b>b</b> <i>c</i></li></ul><p>end</p>');
  assert.equal(rich('- a'), '<ul><li>a</li></ul>'); assert.equal(rich('2 * 3 * 4 #5'), '<p>2 * 3 * 4 #5</p>');
  assert.equal(rich('[us](https://x.be/?a=1&b=2)'), '<p><a href="https://x.be/?a=1&#38;b=2">us</a></p>');
});
test('nothing in the text can become code', () => {
  for (const t of ['<img src=x onerror=alert(1)>', '[x](javascript:alert(1))', '[x](https://a"onclick="y)', '# <b>', '- <script>'])
    assert.doesNotMatch(rich(t), /<(img|script)|href="javascript|"onclick|<b>/, t);
});
