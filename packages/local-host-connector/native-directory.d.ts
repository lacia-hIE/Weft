import type {ReactElement} from 'react';
import type {DirectoryListing} from '@deepseek-ai/dsh-host-directory-picker/types';

/** Build-time facade for the pinned, unmodified DSH component; no second implementation. */
export declare function DirectoryBrowser(props:{
  open:boolean;
  busy:boolean;
  listDirectory(path?:string,signal?:AbortSignal):Promise<DirectoryListing>;
  create?:{
    directory(path:string,name:string):Promise<string>;
    labels:{
      newFolder:string;
      folderName:string;
      untitledFolder:string;
      createIn(name:string):string;
      create:string;
    };
  };
  onOpen(path:string):void;
  onClose():void;
  labels:{
    title:string;
    home:string;
    cancel:string;
    open:string;
    editPath:string;
    loading:string;
    truncated:string;
    showHidden:string;
  };
}):ReactElement|null;
