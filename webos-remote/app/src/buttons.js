// Button names accepted by the webOS pointer input socket ("type:button\nname:<NAME>\n\n").
// Grouped so the UI can render every Magic Remote key; names are what the TV expects.

export const BUTTON_GROUPS = {
  navigation: ['UP', 'DOWN', 'LEFT', 'RIGHT', 'ENTER', 'BACK', 'HOME', 'EXIT'],
  volume: ['VOLUMEUP', 'VOLUMEDOWN', 'MUTE'],
  channel: ['CHANNELUP', 'CHANNELDOWN'],
  numbers: ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'DASH', 'ASTERISK'],
  colors: ['RED', 'GREEN', 'YELLOW', 'BLUE'],
  media: ['PLAY', 'PAUSE', 'STOP', 'REWIND', 'FASTFORWARD', 'RECORD', 'RECLIST'],
  menus: [
    'MENU', // settings
    'QMENU', // quick settings (gear on the Magic Remote)
    'INFO',
    'GUIDE',
    'PROGRAM',
    'LIST',
    'RECENT',
    'MYAPPS',
    'INPUT_HUB',
    'SCREEN_REMOTE', // the "..." / three-dot key on newer Magic Remotes
    'SEARCH',
    'TV',
    'TIMER',
  ],
  accessibility: ['EZPIC', 'EYE_Q', 'CC', 'AD', 'SAP', 'TELETEXT', 'TEXTOPTION', 'ASPECT_RATIO', 'LIVE_ZOOM', 'MAGNIFIER_ZOOM', '3D_MODE'],
  shortcuts: ['NETFLIX', 'AMAZON'],
  power: ['POWER'],
};

export const BUTTONS = new Set(Object.values(BUTTON_GROUPS).flat());

export function isButton(name) {
  return typeof name === 'string' && BUTTONS.has(name);
}
