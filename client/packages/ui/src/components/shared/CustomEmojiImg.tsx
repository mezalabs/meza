import { getMediaURL } from '@meza/core';
import {
  type ComponentPropsWithRef,
  type CSSProperties,
  useState,
} from 'react';
import { useMediaImage } from '../../hooks/useMediaImage.ts';

/** Before the second try: a picker full of emojis can overload a proxy. */
const RETRY_DELAY_MS = 500;

interface CustomEmojiImgProps extends ComponentPropsWithRef<'span'> {
  /** The emoji's stored `/media/<id>` URL; unknown shows the name. */
  imageUrl: string | undefined;
  name: string;
  /** Its name shows beside it: a failed one leaves its space, not the name. */
  nameBeside?: boolean;
  /** For the picture alone; `className` is for its name in text. */
  imgClassName?: string;
  imgStyle?: CSSProperties;
}

/**
 * A custom emoji's picture. One that fails to load is tried once more, then
 * shows as its `:name:` (deleted, expired link, cut off in the background)
 * until the app is back (useMediaImage). Other props, `ref` included, go to
 * whichever shows, so it can be a menu's trigger.
 */
export function CustomEmojiImg({
  imageUrl,
  name,
  className,
  imgClassName,
  imgStyle,
  nameBeside,
  ...rest
}: CustomEmojiImgProps) {
  const [retried, setRetried] = useState(false);
  const image = useMediaImage(
    imageUrl &&
      getMediaURL(imageUrl.replace('/media/', '')) + (retried ? '&_r=1' : ''),
  );
  if (!image && nameBeside) {
    return (
      <span
        {...rest}
        className={`block ${imgClassName ?? ''}`}
        style={imgStyle}
      />
    );
  }
  if (!image) {
    return (
      <span {...rest} className={className}>
        :{name}:
      </span>
    );
  }
  return (
    <img
      {...(rest as ComponentPropsWithRef<'img'>)}
      key={image.key}
      src={image.src}
      onError={() => {
        if (retried) image.onError();
        else setTimeout(() => setRetried(true), RETRY_DELAY_MS);
      }}
      onLoad={image.onLoad}
      alt={`:${name}:`}
      loading="lazy"
      className={imgClassName}
      style={imgStyle}
    />
  );
}
