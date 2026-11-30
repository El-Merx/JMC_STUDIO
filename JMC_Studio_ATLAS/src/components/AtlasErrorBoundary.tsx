import {Component,type ReactNode} from 'react';
export class AtlasErrorBoundary extends Component<{children:ReactNode},{error:Error|null}>{
 state={error:null as Error|null};
 static getDerivedStateFromError(error:Error){return {error};}
 componentDidCatch(error:Error){console.error('ATLAS render error',error);}
 render(){if(!this.state.error)return this.props.children;return <main role="alert" style={{padding:32,color:'#f2eee5',background:'#101316',minHeight:'100vh',fontFamily:'system-ui'}}><h1>ATLAS encontró un error de interfaz</h1><p>No se eliminaron los proyectos guardados. Recargar puede descartar cambios que aún no se hayan respaldado.</p><pre style={{whiteSpace:'pre-wrap'}}>{this.state.error.message}</pre><button onClick={()=>{if(window.confirm('¿Recargar y descartar los cambios que no se hayan respaldado?'))location.reload();}}>Recargar estudio</button></main>;}
}
