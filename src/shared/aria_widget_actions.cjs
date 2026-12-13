'use strict';

// W3C ARIA widget roles carry interaction semantics even when the implementation
// does not expose cursor:pointer, onclick or a native interactive tag. Both the
// DOM and CDP AX readers must use this single map or one layer will advertise a
// widget as actionable while the other silently drops its actions.
const CLICK_FOCUS = Object.freeze(['click', 'focus']);

module.exports = Object.freeze({
  combobox: CLICK_FOCUS,
  listbox: CLICK_FOCUS,
  option: CLICK_FOCUS,
  menu: CLICK_FOCUS,
  menubar: CLICK_FOCUS,
  menuitem: CLICK_FOCUS,
  menuitemcheckbox: CLICK_FOCUS,
  menuitemradio: CLICK_FOCUS,
  tab: CLICK_FOCUS,
  tablist: CLICK_FOCUS,
  treeitem: CLICK_FOCUS,
  gridcell: CLICK_FOCUS,
  row: CLICK_FOCUS,
  switch: CLICK_FOCUS,
  spinbutton: Object.freeze(['type', 'focus']),
  searchbox: Object.freeze(['type', 'setContent', 'clear', 'focus']),
});
