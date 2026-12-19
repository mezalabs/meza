// meza-voice-keys.exe: tells Meza when the keys of its voice binds go down or
// up while another app has focus. Meza starts it for the length of a call.
//
// Windows hands raw input for the whole keyboard to whoever asks for it, so
// every key arrives here. Keys that are not watched are dropped at once in
// onRawKey: never written, stored, counted or logged. There is no network or
// file access.
//
// A process of its own, because a process has only one raw input registration
// per device class and Chromium may want Meza's.
//
// stdin, one command per line (numbers are decimal):
//   watch <vk> <vk> ...    watch exactly these virtual keys
//   char <code unit>       which key types this UTF-16 character?
// stdout, one event per line:
//   ready                  raw input is registered
//   down <vk> / up <vk>    a watched key changed; modifiers by generic code
//   char <code unit> <vk> <shift state> <decimal>
//                          vk 0: no key types it; decimal 1: the number pad's
//                          decimal key does
//
// It exits when stdin closes, which also happens when Meza crashes.

#define WIN32_LEAN_AND_MEAN
#define UNICODE
#include <windows.h>
#include <stdlib.h>
#include <string.h>

#define WM_WATCH (WM_APP + 1)
#define WM_CHAR_QUERY (WM_APP + 2)

// Held keys are checked this often, and let go once they read as up twice: one
// miss can be a key whose state Windows hasn't updated yet.
#define RECHECK_MS 50
#define RECHECK_MISSES 2

static BYTE watched[256];
static BYTE held[256];
static BYTE misses[256];
static HWND window;

static void writeLine(const char *line, int length) {
  DWORD written;
  if (!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), line, (DWORD)length, &written,
                 NULL)) {
    ExitProcess(0);  // nobody is listening
  }
}

static void reportKey(int vk, BOOL down) {
  char line[32];
  writeLine(line, wsprintfA(line, down ? "down %d\n" : "up %d\n", vk));
}

static BOOL isModifier(int vk) {
  return vk == VK_SHIFT || vk == VK_CONTROL || vk == VK_MENU ||
         vk == VK_LWIN || vk == VK_RWIN;
}

// Number pad keys, and the navigation key Windows reports for each one without
// NumLock, and with NumLock while Shift is held.
static const BYTE numpadKeys[][2] = {
    {VK_NUMPAD0, VK_INSERT}, {VK_NUMPAD1, VK_END},  {VK_NUMPAD2, VK_DOWN},
    {VK_NUMPAD3, VK_NEXT},   {VK_NUMPAD4, VK_LEFT}, {VK_NUMPAD5, VK_CLEAR},
    {VK_NUMPAD6, VK_RIGHT},  {VK_NUMPAD7, VK_HOME}, {VK_NUMPAD8, VK_UP},
    {VK_NUMPAD9, VK_PRIOR},  {VK_DECIMAL, VK_DELETE},
};
#define NUMPAD_KEYS (sizeof numpadKeys / sizeof *numpadKeys)

static int numpadKeyFor(int navigation) {
  for (int i = 0; i < (int)NUMPAD_KEYS; i++) {
    if (numpadKeys[i][1] == navigation) return numpadKeys[i][0];
  }
  return 0;
}

static BOOL readsAsDown(int vk) {
  if (GetAsyncKeyState(vk) & 0x8000) return TRUE;
  // A number pad key may be down under its navigation code.
  for (int i = 0; i < (int)NUMPAD_KEYS; i++) {
    if (numpadKeys[i][0] == vk) {
      return (GetAsyncKeyState(numpadKeys[i][1]) & 0x8000) != 0;
    }
  }
  return FALSE;
}

static void release(int vk) {
  held[vk] = 0;
  reportKey(vk, FALSE);
}

// The timer runs only while a key is held, so the process otherwise sleeps.
static void hold(int vk) {
  held[vk] = 1;
  misses[vk] = 0;
  // Without it a key could stay held for good. Meza handles the exit.
  if (!SetTimer(window, 1, RECHECK_MS, NULL)) ExitProcess(1);
}

static void watch(const BYTE *keys) {
  memcpy(watched, keys, sizeof watched);
  for (int vk = 1; vk < 255; vk++) {
    held[vk] = 0;
    if (!watched[vk] || !readsAsDown(vk)) continue;
    hold(vk);
    // A key that is already down was not pressed for Meza, and its auto-repeat
    // must not look like a press. A modifier still counts.
    if (isModifier(vk)) reportKey(vk, TRUE);
  }
}

static void answerChar(WCHAR c) {
  // The layout in use, not the default one this process started with.
  DWORD thread = GetWindowThreadProcessId(GetForegroundWindow(), NULL);
  HKL layout = GetKeyboardLayout(thread);
  SHORT key = VkKeyScanExW(c, layout);
  int vk = LOBYTE(key), state = HIBYTE(key);
  if (key == -1 || state > 7) vk = state = 0;
  // '.' or ',' depending on the layout.
  int decimal = MapVirtualKeyExW(VK_DECIMAL, MAPVK_VK_TO_CHAR, layout) == c;
  char line[64];
  writeLine(line, wsprintfA(line, "char %d %d %d %d\n", (int)c, vk, state,
                            decimal));
}

static void onRawKey(HRAWINPUT handle) {
  RAWINPUT input;
  UINT size = sizeof input;
  if (GetRawInputData(handle, RID_INPUT, &input, &size,
                      sizeof(RAWINPUTHEADER)) == (UINT)-1 ||
      input.header.dwType != RIM_TYPEKEYBOARD) {
    return;
  }
  int vk = input.data.keyboard.VKey;
  if (vk == 0 || vk >= 255) return;
  // The separate navigation keys have the E0 flag, the number pad doesn't. So
  // a bind on number pad 0 works whatever Shift and NumLock make of the key.
  if (!watched[vk] && !(input.data.keyboard.Flags & RI_KEY_E0)) {
    vk = numpadKeyFor(vk);
  }
  if (!watched[vk]) return;

  BOOL down = !(input.data.keyboard.Flags & RI_KEY_BREAK);
  misses[vk] = 0;
  if (down == held[vk]) return;  // auto-repeat
  if (!down) {
    release(vk);
    return;
  }
  hold(vk);
  reportKey(vk, TRUE);
}

// No key-up arrives while the lock screen, a UAC prompt or an app running as
// administrator has the keyboard. The key reads as up there.
static void recheckHeld(void) {
  BOOL any = FALSE;
  for (int vk = 1; vk < 255; vk++) {
    if (!held[vk]) continue;
    if (readsAsDown(vk)) misses[vk] = 0;
    else if (++misses[vk] >= RECHECK_MISSES) release(vk);
    any |= held[vk];
  }
  if (!any) KillTimer(window, 1);
}

static LRESULT CALLBACK onMessage(HWND hwnd, UINT message, WPARAM wParam,
                                  LPARAM lParam) {
  switch (message) {
    case WM_INPUT:
      onRawKey((HRAWINPUT)lParam);
      break;  // DefWindowProc frees the input
    case WM_TIMER:
      recheckHeld();
      return 0;
    case WM_WATCH:
      watch((const BYTE *)lParam);
      return 0;
    case WM_CHAR_QUERY:
      answerChar((WCHAR)wParam);
      return 0;
  }
  return DefWindowProcW(hwnd, message, wParam, lParam);
}

static void runCommand(char *line) {
  if (strncmp(line, "watch", 5) == 0) {
    BYTE keys[256] = {0};
    char *at = line + 5;
    for (;;) {
      char *end;
      long vk = strtol(at, &end, 10);
      if (end == at) break;
      if (vk > 0 && vk < 255) keys[vk] = 1;
      at = end;
    }
    SendMessageW(window, WM_WATCH, 0, (LPARAM)keys);
  } else if (strncmp(line, "char ", 5) == 0) {
    SendMessageW(window, WM_CHAR_QUERY, (WPARAM)strtol(line + 5, NULL, 10), 0);
  }
}

static DWORD WINAPI readCommands(LPVOID unused) {
  (void)unused;
  HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
  char line[512];
  DWORD length = 0, got;
  char c;
  while (ReadFile(in, &c, 1, &got, NULL) && got == 1) {
    if (c != '\n') {
      if (length == sizeof line - 1) ExitProcess(2);  // not Meza
      line[length++] = c;
      continue;
    }
    line[length] = 0;
    length = 0;
    runCommand(line);
  }
  ExitProcess(0);
}

int WINAPI WinMain(HINSTANCE instance, HINSTANCE previous, LPSTR args,
                   int show) {
  (void)previous;
  (void)args;
  (void)show;

  WNDCLASSW class = {0};
  class.lpfnWndProc = onMessage;
  class.hInstance = instance;
  class.lpszClassName = L"MezaVoiceKeys";
  if (!RegisterClassW(&class)) return 1;
  window = CreateWindowW(class.lpszClassName, L"", 0, 0, 0, 0, 0, HWND_MESSAGE,
                         NULL, instance, NULL);
  if (!window) return 1;

  // Generic desktop page, keyboard. INPUTSINK: also without focus.
  RAWINPUTDEVICE keyboard = {0};
  keyboard.usUsagePage = 0x01;
  keyboard.usUsage = 0x06;
  keyboard.dwFlags = RIDEV_INPUTSINK;
  keyboard.hwndTarget = window;
  if (!RegisterRawInputDevices(&keyboard, 1, sizeof keyboard)) return 1;
  writeLine("ready\n", 6);

  HANDLE reader = CreateThread(NULL, 0, readCommands, NULL, 0, NULL);
  if (!reader) return 1;
  CloseHandle(reader);

  MSG message;
  while (GetMessageW(&message, NULL, 0, 0) > 0) DispatchMessageW(&message);
  return 0;
}
