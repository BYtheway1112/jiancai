// A service worker cannot create blob URLs. Only this extension origin can
// join the channel. Never hand remote or page-provided URLs to downloads.
const channel = new BroadcastChannel('jiancai-download-blob');
channel.onmessage = ({data}) => {
    if (data?.blob instanceof Blob) {
        channel.postMessage({id: data.id, url: URL.createObjectURL(data.blob)});
    } else if (typeof data?.revoke === 'string') {
        URL.revokeObjectURL(data.revoke);
    }
};
export {};
