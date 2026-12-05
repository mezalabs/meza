"""Check go test -json stdout against caller-supplied, independently expected outcomes."""

import json


def verify_events(lines, package, expected):
    """Require a run + exact outcome per case/subtest, then package success.

    Raises ValueError on incomplete evidence. The caller must *also* check
    the go process exit code, disable caching and supply the trusted manifest.
    """
    if not expected or not all(name and result in ('pass', 'skip')
                               for name, result in expected.items()):
        raise ValueError('expected named pass/skip cases')
    started = set()
    finished = set()
    package_passed = False
    for line in lines:
        event = json.loads(line)
        if event.get('Package') != package:
            continue
        action = event['Action']
        name = event.get('Test')
        if package_passed:
            raise ValueError('events after package pass')
        if action == 'fail':
            raise ValueError(f'failed: {name or package}')
        if name is None:
            if action == 'skip':
                raise ValueError(f'skipped package: {package}')
            package_passed = action == 'pass'
        elif action == 'run':
            if name not in expected or name in started:
                raise ValueError(f'unexpected or duplicate run: {name}')
            started.add(name)
        elif action in ('pass', 'skip'):
            if name not in started or name in finished or action != expected[name]:
                raise ValueError(f'unexpected {action}: {name}')
            finished.add(name)
    if not package_passed or expected.keys() != finished:
        raise ValueError(f'incomplete {package}; missing outcomes: {sorted(expected.keys() - finished)}')
