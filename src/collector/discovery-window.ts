// Creator feeds are newest first. mixPosts yields episodes in publication order.
export function discoveryWindow(order: 'newest' | 'oldest', afterWorkId?: string, beforeWorkId?: string) {
    const [start, stop] = order === 'newest' ? [beforeWorkId, afterWorkId] : [afterWorkId, beforeWorkId];
    let collecting = !start;
    return (id: string) => {
        if (id === stop) return 'stop';
        if (!collecting) {
            if (id === start) collecting = true;
            return 'skip';
        }
        return id === start ? 'skip' : 'take';
    };
}
