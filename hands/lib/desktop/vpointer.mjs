// zwlr_virtual_pointer_v1 over the wire client (WAVE1-FULL-PRODUCT.md §3.3; Lane C).
//
// Hyprland 0.57.2 advertises zwlr_virtual_pointer_manager_v1, so pointer input
// needs nothing installed and no root. Requests (wlr-virtual-pointer-unstable-v1):
//   manager: create_virtual_pointer(seat?, id)=0, destroy=1
//   pointer: motion=0, motion_absolute(time, x, y, x_extent, y_extent)=1,
//            button(time, button, state)=2, axis(time, axis, fixed)=3, frame=4,
//            axis_source(source)=5, axis_stop(time, axis)=6,
//            axis_discrete(time, axis, fixed, discrete)=7, destroy=8
// The seat is passed as null: the compositor's default seat.

export const MANAGER_IFACE = 'zwlr_virtual_pointer_manager_v1';
/** linux/input-event-codes.h */
export const BTN = Object.freeze({ left: 0x110, right: 0x111, middle: 0x112 });
export const AXIS = Object.freeze({ vertical: 0, horizontal: 1 });
export const AXIS_SOURCE_WHEEL = 0;
/** wl_pointer axis units per wheel click (libinput's 15 degrees). */
export const WHEEL_STEP = 15;

const OP = Object.freeze({ motion: 0, motionAbsolute: 1, button: 2, axis: 3, frame: 4, axisSource: 5, axisStop: 6, axisDiscrete: 7, destroy: 8 });
const fail = (code, msg) => Object.assign(new Error(msg), { code });
const u32 = (n) => (Math.trunc(n) >>> 0);

/**
 * Bind the manager and create one virtual pointer on the default seat.
 * Throws {code:'NOT_ALLOWED'} when the compositor does not offer it, and the
 * protocol error when it refuses (for example a permission rule).
 * @param {{wayland: Awaited<ReturnType<import('./wayland.mjs').connectWayland>>}} deps
 */
export async function createVirtualPointer({ wayland }) {
  if (!wayland?.has?.(MANAGER_IFACE)) throw fail('NOT_ALLOWED', `compositor has no ${MANAGER_IFACE}`);
  const mgr = wayland.bind(MANAGER_IFACE, 2);
  const ptr = wayland.newId();
  wayland.request(mgr, 0, [['o', 0], ['n', ptr]]);
  await wayland.roundtrip();
  let closed = false;
  const req = (op, args) => {
    if (closed) throw fail('INTERNAL', 'virtual pointer closed');
    wayland.request(ptr, op, args);
  };
  return {
    /** Absolute motion: (x, y) inside an extent (w, h), all unsigned integers. */
    motionAbsolute(x, y, w, h, t) {
      if (![x, y, w, h].every(Number.isInteger) || w <= 0 || h <= 0 || x < 0 || y < 0 || x > w || y > h) {
        throw fail('INVALID_REQUEST', 'virtual pointer: point outside extent');
      }
      req(OP.motionAbsolute, [['u', u32(t)], ['u', x], ['u', y], ['u', w], ['u', h]]);
    },
    button(code, pressed, t) {
      if (!Object.values(BTN).includes(code)) throw fail('INVALID_REQUEST', 'virtual pointer: button not allowed');
      req(OP.button, [['u', u32(t)], ['u', code], ['u', pressed ? 1 : 0]]);
    },
    axis(axis, value, t) {
      if (axis !== 0 && axis !== 1) throw fail('INVALID_REQUEST', 'virtual pointer: bad axis');
      req(OP.axis, [['u', u32(t)], ['u', axis], ['f', value]]);
    },
    axisSource(source) {
      req(OP.axisSource, [['u', source]]);
    },
    axisDiscrete(axis, value, discrete, t) {
      if (axis !== 0 && axis !== 1) throw fail('INVALID_REQUEST', 'virtual pointer: bad axis');
      req(OP.axisDiscrete, [['u', u32(t)], ['u', axis], ['f', value], ['i', discrete]]);
    },
    frame() {
      req(OP.frame, []);
    },
    close() {
      if (closed) return;
      try {
        wayland.request(ptr, OP.destroy, []);
        wayland.request(mgr, 1, []);
      } catch {
        // connection already gone
      }
      closed = true;
    },
  };
}
