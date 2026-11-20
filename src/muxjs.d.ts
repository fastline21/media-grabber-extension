declare module 'mux.js' {
  const muxjs: {
    mp4: {
      Transmuxer: new (options?: {
        remux?: boolean;
        keepOriginalTimestamps?: boolean;
        baseMediaDecodeTime?: number;
      }) => {
        on(event: 'data', callback: (segment: { initSegment?: Uint8Array; data?: Uint8Array }) => void): void;
        on(event: 'done', callback: () => void): void;
        push(data: Uint8Array): void;
        flush(): void;
        dispose?(): void;
      };
    };
    codecs?: any;
    flv?: any;
    mp2t?: any;
  };
  export default muxjs;
}

