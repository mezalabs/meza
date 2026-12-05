import { hydrateAuth } from '@meza/core/auth-bootstrap';

// No gateway, React shell, native hooks or push/bootstrap consumers until the
// complete persisted auth snapshot has been validated. No localStorage fallback.
hydrateAuth()
  .then(() => import('./main.tsx'))
  .catch(() => {
    const root = document.getElementById('root');
    if (root) {
      root.textContent =
        'Could not restore this session. Check browser storage and reload. ';
      const retry = document.createElement('button');
      retry.textContent = 'Reload';
      retry.onclick = () => location.reload();
      root.append(retry);
    }
  });
