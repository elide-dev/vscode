import { expect, test } from "bun:test";
import { guestTestFilter, isGuestTestFile, scanGuestTests } from "../src/index.js";

test("guest file conventions ignore dependencies, declarations and helper modules", () => {
  const files = ["spec.ts", "nested/cart.spec.tsx", "test/x.cjs", "__tests__/x.js", "test/x.d.ts", "a_test.py", "test_a.py", "test/helper.py", "vendor/test/x.ts", ".dev/a.test.js", "../a.test.ts"];
  expect(files.filter(isGuestTestFile)).toEqual(["nested/cart.spec.tsx", "test/x.cjs", "__tests__/x.js", "a_test.py", "test_a.py"]);
});

test("literal registrations keep nested suite paths but not comments, strings or computed names", () => {
  const tests = scanGuestTests(`// test('comment', f)
const note = "test('text', f)";
describe('outer', () => {
  describe('inner', () => { it.skip('one', f); });
  test('one', f);
});
/* test('skip', f) */ test('prefix' + value, f);
test('last', f);`, false);
  expect(tests).toEqual([
    { name: "one", containers: ["outer", "inner"], line: 3 },
    { name: "one", containers: ["outer"], line: 4 },
    { name: "last", containers: [], line: 7 },
  ]);
  const { where } = guestTestFilter("cart.test.ts", [tests[0]!]);
  expect(where).toContain('parents == ["outer","inner"]');
});

test("Python selectors separate classes and preserve parameterized cases", () => {
  const tests = scanGuestTests(`"""
def test_doc(): pass
"""
class Math(unittest.TestCase):
    def test_one(self): pass
class TestOther:
    async def test_one(self): pass
def test_top(): pass`, true);
  expect(tests).toEqual([
    { name: "test_one", containers: ["Math"], line: 4 },
    { name: "test_one", containers: ["TestOther"], line: 6 },
    { name: "test_top", containers: [], line: 7 },
  ]);
  const pattern = new RegExp(guestTestFilter("test_a.py", [tests[1]!])["test-name-pattern"]!);
  expect(["Math > test_one", "TestOther > test_one[2]", "TestOther > test_one_more"].filter(x => pattern.test(x))).toEqual(["TestOther > test_one[2]"]);
});
