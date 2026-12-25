import React, { useEffect, useState } from 'react';
import { Disc3, ListMusic, Mic2, Music } from 'lucide-react';
import { stripImageFormatWebp } from '../../api/embyClient';

export type MusicCoverFallbackIcon = 'disc' | 'music' | 'mic' | 'playlist';

interface MusicCoverImageProps {
  src?: string;
  alt: string;
  fallbackIcon?: MusicCoverFallbackIcon;
  iconClassName?: string;
  className?: string;
  loading?: 'lazy' | 'eager';
  decoding?: 'async' | 'auto' | 'sync';
  decorative?: boolean;
}

const renderFallbackIcon = (icon: MusicCoverFallbackIcon, className: string) => {
  switch (icon) {
    case 'disc':
      return <Disc3 className={className} />;
    case 'mic':
      return <Mic2 className={className} />;
    case 'playlist':
      return <ListMusic className={className} />;
    default:
      return <Music className={className} />;
  }
};

export const MusicCoverImage: React.FC<MusicCoverImageProps> = React.memo(
  ({
    src,
    alt,
    fallbackIcon = 'music',
    iconClassName = 'w-8 h-8',
    className = 'w-full h-full object-cover',
    loading,
    decoding = 'async',
    decorative = false,
  }) => {
    const [activeSrc, setActiveSrc] = useState(src || '');
    const [retriedNoWebp, setRetriedNoWebp] = useState(false);
    const [failed, setFailed] = useState(!src);

    useEffect(() => {
      setActiveSrc(src || '');
      setRetriedNoWebp(false);
      setFailed(!src);
    }, [src]);

    if (!activeSrc || failed) {
      if (decorative) return null;
      return (
        <div className="w-full h-full flex items-center justify-center text-slate-500">
          {renderFallbackIcon(fallbackIcon, iconClassName)}
        </div>
      );
    }

    return (
      <img
        src={activeSrc}
        alt={decorative ? '' : alt}
        aria-hidden={decorative ? true : undefined}
        loading={loading}
        decoding={decoding}
        onError={() => {
          if (!retriedNoWebp) {
            const noWebp = stripImageFormatWebp(activeSrc);
            if (noWebp && noWebp !== activeSrc) {
              setRetriedNoWebp(true);
              setActiveSrc(noWebp);
              return;
            }
          }
          setFailed(true);
        }}
        className={className}
      />
    );
  }
);

export default MusicCoverImage;
