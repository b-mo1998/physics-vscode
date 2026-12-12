export function physicsPage(name:string):string|undefined{
 if(/\.vasp$/i.test(name)||['POSCAR','CONTCAR'].includes(name))return 'Structure';
 const pages:Record<string,string>={EIGENVAL:'Bands',DOSCAR:'Bands',PROCAR:'Bands',CHGCAR:'Charge',CHG:'Charge',ELFCAR:'Charge',LOCPOT:'Charge',XDATCAR:'MD','band.yaml':'Phonons',INCAR:'Inputs',KPOINTS:'Inputs',OUTCAR:'Inputs',OSZICAR:'Inputs','vasprun.xml':'Inputs'};
 return pages[name];
}
