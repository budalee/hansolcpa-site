"""Run with python3 tools/test_check_prices.py. All inputs are synthetic."""
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest


class PriceChecks(unittest.TestCase):
    def test_prices(self):
        row = '  ITEM: { cents: 100, en: "Test", ko: "테스트" },'
        valid = '{"ITEM":"1.00"}'
        cases = [
            (row, valid, 0),
            (row, '{"ITEM":"1","EXTRA":"2"}', 0),
            (row + '\n' + row, valid, 1),
            (row.replace('100', '200') + '\n' + row, valid, 1),
            (row + '\n' + row.replace('100', 'bad'), valid, 1),
            (row + '\n' + row.replace('ITEM', '"ITEM"'), valid, 1),
            (row + row, valid, 1),
            (row.replace('en:', '/* */ cents: 99, en:'), valid, 1),
            (row + '\u2028' + row, valid, 1),
            (row + '\f' + row, valid, 1),
            (row + '\r' + row, valid, 1),
            (row.replace('en:', 'cents: 99, en:'), valid, 1),
            (row.replace('en:', '"cents": 99, en:'), valid, 1),
            (row, '{"ITEM":"1","ITEM":"1"}', 1),
            (row, r'{"ITEM":"2","\u0049TEM":"1"}', 1),
            (row, '{}', 1), (row, '{"ITEM":"2"}', 1), ('', valid, 1),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            for folder in ('tools', 'src', 'supabase/functions/pay'):
                (root / folder).mkdir(parents=True)
            script = root / 'tools/check_prices.py'
            shutil.copyfile(pathlib.Path(__file__).with_name(script.name), script)
            for i, (body, page, expected) in enumerate(cases):
                with self.subTest(case=i):
                    (root / 'src/prices.json').write_text(page, encoding='utf-8')
                    (root / 'supabase/functions/pay/prices.ts').write_text(
                        'export const PRODUCTS = {\n' + body + '\n} as const;\n', encoding='utf-8')
                    result = subprocess.run([shutil.which("python3") or sys.executable, '-I', str(script)],
                                            text=True, capture_output=True, timeout=5)
                    self.assertEqual(result.returncode, expected, result.stderr)
                    if expected:
                        self.assertTrue(result.stderr.startswith('PRICE MISMATCH:'), result.stderr)


if __name__ == '__main__':
    unittest.main()
