import React, {useEffect, useState} from 'react';
import type {PopupServices} from './Popup';
import {PORT} from '../../../bridge/contracts';

export function ArchiveSettings({call}: Pick<PopupServices,'call'>) {
    const [state,setState] = useState({enabled:false,online:false,port:PORT as number});
    const [port,setPort] = useState(String(PORT));
    const [secret,setSecret] = useState('');
    const [error,setError] = useState('');
    const [busy,setBusy] = useState(false);
    async function update(data?: {port:number;secret:string} | null) {
        setBusy(true);
        try {
            const result = await call('archiveSettings',data);
            setState(result);
            if (result?.port) setPort(String(result.port));
            setSecret('');
            setError('');
        } catch (e) { setError((e as Error).message); }
        finally { setBusy(false); }
    }
    useEffect(() => { void update(); },[]);
    useEffect(() => {
        if (!state?.enabled || busy) return;
        const timeout = setTimeout(() => void update(),3000);
        return () => clearTimeout(timeout);
    },[state,busy]);
    return <section className="feature-card extra-buttons">
        <details>
            <summary>本机归档 <span className={'dot '+(state?.online?'online':'')}/>
                {state?.online?'已连接':state?.enabled?'等待连接':'未启用'}</summary>
            {state?.enabled ? <>
                <p>仅连接本机端口 {state.port}。断开后会移除浏览器中的配对密钥。</p>
                <button className="add-target" disabled={busy} onClick={() => update(null)}>断开并清除配对</button>
            </> : <>
                <p>在本机启动 Bridge，运行 jiancai pair。仅粘贴你自己生成的密钥。连接后允许服务在后台打开作品页并接收视频。</p>
                <label className="field-label">本机端口<input type="number" value={port} onChange={e=>setPort(e.target.value)}/></label>
                <label className="field-label">配对密钥<input type="password" autoComplete="off" value={secret} onChange={e=>setSecret(e.target.value.trim())}/></label>
                <button className="solid-button" disabled={busy || !secret} onClick={() => update({port:Number(port),secret})}>连接本机服务</button>
            </>}
            {error && <small role="alert">{error}</small>}
        </details>
    </section>;
}
