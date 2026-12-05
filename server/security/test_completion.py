import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from completion import verify_events


# Deliberately inert package, not an inventory of the live tests.
PACKAGE = 'example.invalid/fixture'
CASES = {'TestGate': 'pass', 'TestGate/required': 'pass', 'TestGate/manual': 'skip'}


class Completion(unittest.TestCase):
    def test_go_selection(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'go.mod').write_text(f'module {PACKAGE}\n\ngo 1.25\n')
            (root / 'gate_test.go').write_text('''package fixture
import "testing"
func TestGate(t *testing.T) {
    t.Run("required", func(t *testing.T) { if testing.Short() { t.Skip("not evidence") } })
    t.Run("manual", func(t *testing.T) { t.Skip("manual") })
}
''')
            def events(*flags):
                # All four invocations exit zero, including the filtered ones.
                return subprocess.check_output(
                    ['go', 'test', '-json', '-count=1', *flags, '.'], cwd=root,
                    text=True, timeout=90).splitlines()

            verify_events(events('-run=.', '-skip=^$'), PACKAGE, CASES)
            for flags in [('-run=^Nothing$',), ('-skip=TestGate/required',), ('-short',)]:
                with self.subTest(flags=flags), self.assertRaises(ValueError):
                    verify_events(events(*flags), PACKAGE, CASES)

    def test_incomplete_and_contradictory_records(self):
        def record(action, name=None):
            event = {'Package': PACKAGE, 'Action': action}
            if name is not None:
                event['Test'] = name
            return json.dumps(event)

        run, passed = record('run', 'TestA'), record('pass', 'TestA')
        end = record('pass')
        expected = {'TestA': 'pass'}
        verify_events([run, passed, end], PACKAGE, expected)
        for lines in [[], [end], [run, end], [passed, end], [run, passed],
                      [run, run, passed, end], [run, passed, passed, end],
                      [run, record('fail', 'TestA'), end], [end, run, passed],
                      [run, passed, record('run', 'TestExtra'), end]]:
            with self.subTest(lines=lines), self.assertRaises(ValueError):
                verify_events(lines, PACKAGE, expected)
        with self.assertRaises(ValueError):
            verify_events([end], PACKAGE, {})
        with self.assertRaises(ValueError):
            verify_events([run, passed, end], PACKAGE, {'TestA': 'skip'})
        with self.assertRaises(ValueError):
            verify_events([run, passed, end], 'example.invalid/other', expected)


if __name__ == '__main__':
    unittest.main()
