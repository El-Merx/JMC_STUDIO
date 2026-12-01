// One conservative lease for physical native audio within the desktop server.
// Preferences never imply ownership; acquisition is synchronous before any async driver work.
export function createAudioDeviceOwner() {
  let active = null;
  return {
    acquire(kind, id) {
      if (active) throw Object.assign(new Error('Dispositivo ocupado por '+active.kind+'. Cierra esa sesión antes de cambiar el motor.'),{statusCode:409});
      const token=Symbol(kind);
      active={token,kind,id:String(id),since:Date.now()};
      return { release(){if(active?.token===token) active=null;} };
    },
    status(){return active ? {kind:active.kind,id:active.id,since:active.since} : null;},
  };
}
